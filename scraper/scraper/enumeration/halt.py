"""Stopping rules: how an enumeration gives up, and where it left off.

Four reasons and no others, because a sweep that can invent its own reason can
always talk itself out of stopping:

``consecutive-vacancy``
    k misses in a row means the address space ran out, not that we stopped early.
``budget-exhausted``
    the governor refused; nothing was sent, and the ledger says where to resume.
``robots-disallow``
    the site asked us not to, which outranks any curiosity about what is next.
``rate-limit``
    a 429 is a stop, not a retry-with-patience: the sweep ends and the operator
    decides when to come back.

A halt always writes a ledger row — reason plus the URL to restart from — so a
stopped sweep is resumable rather than something to be started again from the
top of the address space.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from ..core.robots import Robots
from ..core.state import State

CONSECUTIVE_VACANCY = "consecutive-vacancy"
BUDGET_EXHAUSTED = "budget-exhausted"
ROBOTS_DISALLOW = "robots-disallow"
RATE_LIMIT = "rate-limit"
HALT_REASONS = (CONSECUTIVE_VACANCY, BUDGET_EXHAUSTED, ROBOTS_DISALLOW, RATE_LIMIT)

DEFAULT_K = 12
LEDGER_PREFIX = "halt:"

__all__ = [
    "BUDGET_EXHAUSTED",
    "CONSECUTIVE_VACANCY",
    "DEFAULT_K",
    "HALT_REASONS",
    "LEDGER_PREFIX",
    "RATE_LIMIT",
    "ROBOTS_DISALLOW",
    "HaltPolicy",
    "Progress",
    "last_stop",
    "ledger_key",
    "remember",
    "resume_position",
]


@dataclass
class Progress:
    """What a sweep has done so far — the only thing a halt policy reads."""

    probed: int = 0
    vacancies: int = 0
    alive: list[str] = field(default_factory=list)
    rate_limited: bool = False
    retry_after: float | None = None
    budget_exhausted: bool = False
    position: str | None = None


class HaltPolicy:
    """The four stop reasons, evaluated in politeness order.

    Order matters: a budget refusal or a 429 outranks a vacancy count, because
    continuing past either of those is exactly the rudeness this is here to
    prevent. ``robots`` is optional and consulted per URL when present, so a
    caller that has not read the site's rules is not silently bound by them.
    """

    def __init__(self, k: int = DEFAULT_K, robots: Robots | None = None) -> None:
        self.k = max(1, int(k))
        self.robots = robots

    def should_stop(self, progress: Progress, url: str | None = None) -> str | None:
        """The reason to stop now, or None to continue."""
        if progress.budget_exhausted:
            return BUDGET_EXHAUSTED
        if progress.rate_limited:
            return RATE_LIMIT
        if url is not None and self.robots is not None and not self.robots.can_fetch(url):
            return ROBOTS_DISALLOW
        if progress.vacancies >= self.k:
            return CONSECUTIVE_VACANCY
        return None


def ledger_key(host: str) -> str:
    return f"{LEDGER_PREFIX}{(host or '').lower()}"


def remember(
    state: State | None,
    host: str,
    reason: str,
    position: str | None = None,
    probed: int = 0,
    alive: int = 0,
) -> dict[str, object]:
    """Write the stop point. Returns the entry, whether or not a ledger exists."""
    entry: dict[str, object] = {
        "reason": reason,
        "position": position,
        "probed": int(probed),
        "alive": int(alive),
    }
    if state is not None:
        state.kv_set(ledger_key(host), entry)
    return entry


def last_stop(state: State, host: str) -> dict[str, object] | None:
    """The recorded stop for this host, or None if it never halted."""
    stored = state.kv_get(ledger_key(host))
    return stored if isinstance(stored, dict) else None


def resume_position(state: State, host: str) -> str | None:
    """The URL a halted sweep should restart from, or None if it finished."""
    entry = last_stop(state, host)
    if entry is None:
        return None
    position = entry.get("position")
    return position if isinstance(position, str) and position else None
