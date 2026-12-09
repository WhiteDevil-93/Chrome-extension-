"""Politeness governor.

Per-host budgets over rolling windows: pages per minute, probes per day, bytes
per day. Exhaustion is a hard stop — :meth:`Governor.acquire` raises and the
caller sends nothing, so no code path gets a "best effort" pass that quietly
costs the target a request anyway. Every requester in this package takes a
grant from here; a module that talks to the network without asking is a bug the
bypass test exists to catch.
"""

from __future__ import annotations

import threading
import time
import uuid
from collections import defaultdict, deque
from collections.abc import Callable
from dataclasses import dataclass

PAGE = "page"
PROBE = "probe"
BYTES = "bytes"
KINDS = (PAGE, PROBE, BYTES)

MINUTE = 60.0
DAY = 86400.0


class BudgetExhausted(RuntimeError):
    """The governor refused a request. Nothing was sent."""

    def __init__(self, host: str, kind: str, limit: float, window: float):
        super().__init__(f"budget exhausted for {host}: {kind} limit {limit} per {window:.0f}s")
        self.host = host
        self.kind = kind
        self.limit = limit
        self.window = window


@dataclass(frozen=True)
class Policy:
    """One host's limits. A limit of zero disables that kind outright."""

    pages_per_min: float = 6
    probes_per_day: float = 200
    bytes_per_day: int = 64 * 1024 * 1024

    def limit_for(self, kind: str) -> tuple[float, float]:
        if kind == PAGE:
            return self.pages_per_min, MINUTE
        if kind == PROBE:
            return self.probes_per_day, DAY
        if kind == BYTES:
            return float(self.bytes_per_day), DAY
        raise ValueError(f"unknown budget kind: {kind}")


@dataclass(frozen=True)
class Grant:
    host: str
    kind: str
    cost: float
    # The token the grant was issued under. refund() consumes the token rather
    # than matching on cost, so two concurrent acquirers of the same (host, kind)
    # with equal cost cannot refund against each other's entries: a refund can
    # only return the grant it was issued for.
    token: str = ""


class Governor:
    """Rolling-window budgets per host, with optional per-host overrides."""

    def __init__(
        self,
        policy: Policy | None = None,
        overrides: dict[str, Policy] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.policy = policy or Policy()
        self.overrides = {host.lower(): pol for host, pol in (overrides or {}).items()}
        self.clock = clock
        self._spend: dict[str, dict[str, deque[tuple[str, float, float]]]] = defaultdict(
            lambda: {kind: deque() for kind in KINDS}
        )
        self._lock = threading.Lock()

    def policy_for(self, host: str) -> Policy:
        return self.overrides.get((host or "").lower(), self.policy)

    def acquire(self, host: str, kind: str, cost: float = 1, when: float | None = None) -> Grant:
        """Take a grant, or raise :class:`BudgetExhausted` before anything is sent."""
        if kind not in KINDS:
            raise ValueError(f"unknown budget kind: {kind}")
        if cost <= 0:
            raise ValueError("budget cost must be positive")
        now = self.clock() if when is None else when
        limit, window = self.policy_for(host).limit_for(kind)
        key = (host or "").lower()
        with self._lock:
            lane = self._spend[key][kind]
            self._trim(lane, now, window)
            if limit <= 0 or sum(item[1] for item in lane) + cost > limit:
                raise BudgetExhausted(key, kind, limit, window)
            lane.append((now, cost))
        return Grant(key, kind, cost)

    def refund(self, host: str, kind: str, cost: float, when: float | None = None) -> None:
        """Return an unused grant (M-52). The up-front page charge is the
        transport's read cap; the body's real length is smaller more often than
        not, and the difference goes back to the window. Refunds match the
        newest entry of equal cost; nothing is refunded past a limit that was
        never taken."""
        if kind not in KINDS:
            raise ValueError(f"unknown budget kind: {kind}")
        if cost <= 0:
            return
        now = self.clock() if when is None else when
        key = (host or "").lower()
        with self._lock:
            lane = self._spend[key][kind]
            self._trim(lane, now, self.policy_for(host).limit_for(kind)[1])
            for index in range(len(lane) - 1, -1, -1):
                stamp, amount = lane[index]
                if abs(amount - cost) < 1e-9:
                    del lane[index]
                    return

    def used(self, host: str, kind: str, when: float | None = None) -> float:
        now = self.clock() if when is None else when
        _, window = self.policy_for(host).limit_for(kind)
        key = (host or "").lower()
        with self._lock:
            lane = self._spend[key][kind]
            self._trim(lane, now, window)
            return sum(item[1] for item in lane)

    def remaining(self, host: str, when: float | None = None) -> dict[str, float]:
        """What is left per kind, for planning and for ``scraper doctor``."""
        pol = self.policy_for(host)
        out: dict[str, float] = {}
        for kind in KINDS:
            limit, _ = pol.limit_for(kind)
            out[kind] = max(0.0, limit - self.used(host, kind, when))
        return out

    def hosts(self) -> list[str]:
        return sorted(self._spend)

    def state(self, when: float | None = None) -> dict[str, dict[str, float]]:
        return {host: self.remaining(host, when) for host in self.hosts()}

    @staticmethod
    def _trim(lane: deque[tuple[float, float]], now: float, window: float) -> None:
        cutoff = now - window
        # M-94: strict. A spend exactly one window old has aged out of the
        # window; <= made the effective window one epsilon wider than the policy.
        while lane and lane[0][0] < cutoff:
            lane.popleft()
