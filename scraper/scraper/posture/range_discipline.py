"""Range discipline: prove a file exists without downloading it.

Three rules, all of them about what the *host* said rather than what we hoped:

**206-or-refuse.** A media request here asks for one bounded window
(``Range: bytes=0-N``). A host that answers that with ``200`` and the whole body
is a host that does not implement ranges, and treating its reply as proof of a
media file means buffering the file to find out. So a ``200`` is refused, with
its declared length recorded for the report, rather than believed.

**Obey ``Retry-After``.** A 429 carries the host's own number — seconds, or an
HTTP-date — and that number is a request the host made of us. The :class:`Pacer`
puts the host in a window and any validation attempted inside it is refused
*before* the socket is opened, so "we backed off" is provable by a request count
rather than by a log line.

**Back off with jitter.** Retrying a 5xx on a fixed schedule makes every client
of a struggling host arrive together. The delay is exponential, capped, and
scaled by an injected random source, so it is non-deterministic in production
and perfectly reproducible in a test — which is the only way a jitter rule can
be tested at all.

Budgets are taken before each send (one probe grant, one bytes grant for the
window), exactly as the enumerator's prober does: a refused budget must cost
zero requests, not one optimistic extra.

This is the validation half of the same discipline the enumerator already
obeys, and it borrows the enumerator's words for it: the strategy codes are
imported from :mod:`scraper.enumeration.prober` rather than reinvented, so
``ranged-206`` means one thing wherever it appears in a log. What is new here is
the pacing — the prober asks once per candidate; this answers "and when may I ask
this host again?".
"""

from __future__ import annotations

import random
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from urllib.parse import urlsplit

from ..core.budget import BYTES, PROBE, BudgetExhausted, Governor
from ..core.fingerprints import PROBE_SIZE, Fingerprint, order_headers, preset
from ..core.logbook import Logbook
from ..core.targets import guard
from ..enumeration.prober import (
    HOTLINK_REFUSED as HOTLINK,
)
from ..enumeration.prober import (
    NOT_FOUND,
    RATE_LIMITED,
    TRANSPORT_ERROR,
    http_transport,
)
from ..enumeration.prober import (
    RANGE_206 as ALIVE,
)
from ..enumeration.prober import (
    ProbeResponse as RangeResponse,
)

__all__ = [
    "ALIVE",
    "BACKOFF_CAP",
    "BACKOFF_BASE",
    "FULL_BODY",
    "HOTLINK",
    "NOT_FOUND",
    "PROBE_SIZE",
    "RATE_LIMITED",
    "RETRY_WINDOW",
    "TRANSPORT_ERROR",
    "Pacer",
    "RangeDiscipline",
    "RangeResponse",
    "RangeVerdict",
    "retry_after_seconds",
]

# Only the two verdicts the prober has no use for are named here: a success that
# was not a partial, and a request the pacer refused to make yet.
FULL_BODY = "full-body-refused"
RETRY_WINDOW = "retry-window"

BACKOFF_BASE = 1.0
BACKOFF_CAP = 60.0
JITTER_LO = 0.5
JITTER_HI = 1.5

RangeTransport = Callable[[str, list[tuple[str, str]], int], "RangeResponse"]


@dataclass(frozen=True)
class RangeVerdict:
    """One URL's verdict. ``reason`` names the evidence, ``wait`` the host's number."""

    url: str
    alive: bool
    size: int
    reason: str
    status: int = 0
    wait: float | None = None

    def log_line(self) -> str:
        return f"{self.reason} status={self.status} size={self.size}"


class Pacer:
    """Per-host stop signs: the host's own ``Retry-After``, and our backoff curve.

    ``clock`` and ``rng`` are injected because a delay rule that reads the wall
    clock and a global RNG is untestable: the test could only assert that
    *something* happened. With them, the exact delay sequence is reproducible.
    """

    def __init__(
        self,
        clock: Callable[[], float] = time.time,
        rng: Callable[[], float] = random.random,
        logbook: Logbook | None = None,
        cap: float = BACKOFF_CAP,
        base: float = BACKOFF_BASE,
    ) -> None:
        self.clock = clock
        self.rng = rng
        self.logbook = logbook
        self.cap = float(cap)
        self.base = float(base)
        self._blocked_until: dict[str, float] = {}

    def block(self, host: str, seconds: float, reason: str = "rate-limit") -> float:
        """Hold ``host`` off for ``seconds`` (already elapsed time counts against it)."""
        key = (host or "").lower()
        delay = max(0.0, float(seconds))
        until = max(self._blocked_until.get(key, 0.0), self.clock() + delay)
        self._blocked_until[key] = until
        if self.logbook is not None:
            self.logbook.event("host-blocked", host=key, reason=reason, wait=round(delay, 3))
        return delay

    def ready(self, host: str) -> bool:
        return self.seconds_left(host) <= 0.0

    def seconds_left(self, host: str) -> float:
        key = (host or "").lower()
        return max(0.0, self._blocked_until.get(key, 0.0) - self.clock())

    def backoff(self, host: str, attempt: int, reason: str = "server-error") -> float:
        """Exponential, capped, jittered — and it takes the block as it computes."""
        steps = max(0, int(attempt) - 1)
        raw = min(self.cap, self.base * (2.0**steps))
        delay = raw * (JITTER_LO + (JITTER_HI - JITTER_LO) * float(self.rng()))
        return self.block(host, min(delay, self.cap), reason=reason)

    def windows(self) -> dict[str, float]:
        """Remaining block per host, for the report and for ``scraper doctor``."""
        return {host: round(self.seconds_left(host), 3) for host in sorted(self._blocked_until)}


class RangeDiscipline:
    """Validate media URLs with one bounded window, on the host's own terms."""

    def __init__(
        self,
        targets: dict | None = None,
        governor: Governor | None = None,
        transport: RangeTransport | None = None,
        pacer: Pacer | None = None,
        logbook: Logbook | None = None,
        fingerprint: Fingerprint | None = None,
        referer: str | None = None,
        window: int = PROBE_SIZE,
    ) -> None:
        self.targets = targets
        self.governor = governor
        self.transport = transport
        self.pacer = pacer or Pacer(logbook=logbook)
        self.logbook = logbook
        self.fingerprint = fingerprint or preset("chrome131")
        self.referer = referer
        self.window = max(1, int(window))

    def validate(self, url: str) -> RangeVerdict:
        """Ask for one window of bytes. Anything but a 206 is not proof."""
        guard(url, self.targets)
        host = (urlsplit(url).hostname or "").lower()
        if not self.pacer.ready(host):
            wait = self.pacer.seconds_left(host)
            return self._refuse(url, RETRY_WINDOW, wait=wait, host=host)
        try:
            if self.governor is not None:
                self.governor.acquire(host, PROBE)
                self.governor.acquire(host, BYTES, cost=self.window)
        except BudgetExhausted:
            # Refused before the socket: the governor's own exception is the
            # reason, and the request count proves nothing was sent.
            return self._refuse(url, "budget-exhausted", host=host)

        response = self._send(url)
        status = int(response.status)
        if status == 429:
            wait = response.retry_after if response.retry_after is not None else self.pacer.base
            self.pacer.block(host, wait)
            return self._refuse(url, RATE_LIMITED, status=status, wait=wait, host=host)
        if status in (500, 502, 503, 504):
            wait = self.pacer.backoff(host, attempt=2, reason=f"http-{status}")
            return self._refuse(url, f"http-{status}", status=status, wait=wait, host=host)
        if status == 404:
            return self._refuse(url, NOT_FOUND, status=status, host=host)
        if status == 403:
            return self._refuse(url, HOTLINK, status=status, host=host)
        if status == 0:
            return self._refuse(url, TRANSPORT_ERROR, host=host)
        if status == 206:
            declared = _declared_total(response)
            size = declared if declared is not None else int(response.body_len)
            return self._alive(url, size, status, host)
        if status == 200:
            # The host ignored Range. Its Content-Length is still worth recording:
            # it says how much a "yes" would have cost us.
            declared = int(response.content_length or response.body_len or 0)
            return self._refuse(
                url, FULL_BODY, status=status, host=host, size=declared
            )
        return self._refuse(url, f"http-{status}", status=status, host=host)

    def _alive(self, url: str, size: int, status: int, host: str) -> RangeVerdict:
        verdict = RangeVerdict(url=url, alive=True, size=size, reason=ALIVE, status=status)
        if self.logbook is not None:
            self.logbook.event("range-validated", url=url, reason=ALIVE, size=size)
        return verdict

    def _refuse(
        self,
        url: str,
        reason: str,
        *,
        status: int = 0,
        wait: float | None = None,
        host: str = "",
        size: int = 0,
    ) -> RangeVerdict:
        verdict = RangeVerdict(
            url=url, alive=False, size=size, reason=reason, status=status, wait=wait
        )
        if self.logbook is not None:
            self.logbook.event("range-refused", url=url, reason=reason, status=status)
        return verdict

    def _send(self, url: str) -> RangeResponse:
        headers: list[tuple[str, str]] = list(self.fingerprint.headers(self.referer))
        headers.append(("Range", f"bytes=0-{self.window - 1}"))
        ordered: Iterable[tuple[str, str]] = order_headers(headers)
        if self.transport is not None:
            return self.transport(url, list(ordered), self.window)
        return http_transport(url, "GET", list(ordered), targets=self.targets,
                              read_limit=self.window)


def retry_after_seconds(value: object, now: float | None = None) -> float | None:
    """Parse a ``Retry-After`` header: delta-seconds or an HTTP-date.

    The HTTP-date form is not decoration — a CDN that says ``Wed, 21 Oct 2015
    07:28:00 GMT`` is naming a moment, and reading that header as garbage would
    let us hammer it until it answered. A date already in the past is zero, not
    a negative wait: that stop sign has lifted.
    """
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        return max(0.0, float(text))
    except ValueError:
        pass
    try:
        stamp = parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    return max(0.0, stamp.timestamp() - (time.time() if now is None else now))


def _declared_total(response: RangeResponse) -> int | None:
    """The full size from ``Content-Range: bytes 0-99/12345``, if it is there.

    A 206's ``Content-Length`` is the window, not the file; the range header is
    the only place the whole length appears, and reporting a probe window as the
    file's size is how a 40-byte reply turns into a 40-byte download plan.
    """
    text = response.content_range or ""
    _, _, total = text.rpartition("/")
    total = total.strip()
    if not total or total == "*":
        return None
    try:
        return int(total)
    except ValueError:
        return None
