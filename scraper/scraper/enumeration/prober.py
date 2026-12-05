"""Validation: are we looking at media, or at a page that merely says yes?

Two cheap stages, never a whole file: a HEAD for the declared length, then one
ranged GET of the first :data:`~scraper.core.fingerprints.PROBE_SIZE` bytes.
Both stages are metered before they are sent — one probe grant per candidate,
one bytes grant for the ranged read — so a governor refusal costs zero requests
rather than one optimistic extra.

The failure mode this exists for is a host that answers *everything* with a 200:
the soft-404 generator. :class:`Soft404Learner` clusters response lengths per
host and, once three non-media-looking responses come back the same length,
treats that length as the host's not-found page. The clustering is deliberately
simple — same-size real files on a host that omits ``Content-Type`` can be
mistaken for a template — which is why a learned template is only ever used to
*refuse* a candidate, never to believe one.
"""

from __future__ import annotations

import os
from collections import defaultdict, deque
from collections.abc import Callable
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from ..core.budget import BYTES, PROBE, Governor
from ..core.fingerprints import PROBE_SIZE, Fingerprint, order_headers, preset
from ..core.targets import guard, redirect_allower
from ..toolkit import TransportError, confined_request

# Strategy codes: what the response looked like, on both alive and dead ends.
HEAD_LENGTH = "head-length"
RANGE_206 = "ranged-206"
NOT_FOUND = "404"
HOTLINK_REFUSED = "403-hotlink"
RATE_LIMITED = "rate-limit"
SOFT_404 = "soft-404"
EMPTY = "empty-response"
TRANSPORT_ERROR = "transport-error"

GENERATOR_TEMPLATE = "generator-template"
REAL_404 = "real-404"

MIN_SAMPLES = 3
SAMPLE_WINDOW = 6

Transport = Callable[[str, str, list[tuple[str, str]]], "ProbeResponse"]

__all__ = [
    "BYTES",
    "EMPTY",
    "GENERATOR_TEMPLATE",
    "HEAD_LENGTH",
    "HOTLINK_REFUSED",
    "MIN_SAMPLES",
    "NOT_FOUND",
    "PROBE",
    "PROBE_SIZE",
    "RATE_LIMITED",
    "RANGE_206",
    "REAL_404",
    "SOFT_404",
    "TRANSPORT_ERROR",
    "ProbeResponse",
    "ProbeResult",
    "Prober",
    "Soft404Learner",
    "http_transport",
    "is_media_type",
]


@dataclass(frozen=True)
class ProbeResponse:
    """What a transport came back with, reduced to what validation needs."""

    status: int
    content_length: int | None = None
    body_len: int = 0
    content_type: str = ""
    retry_after: float | None = None
    content_range: str = ""


@dataclass(frozen=True)
class ProbeResult:
    """One candidate's verdict. ``strategy`` always names the evidence."""

    url: str
    alive: bool
    size: int
    strategy: str
    retry_after: float | None = None
    soft404: str | None = None


class Soft404Learner:
    """Per-host content-length clustering, learned from suspicious responses.

    Only responses that do not look like media are sampled, so a server that
    says ``video/mp4`` cannot pollute its own template. A learned template is
    sticky: one odd-length response does not unlearn a generator.
    """

    def __init__(self, min_samples: int = MIN_SAMPLES, window: int = SAMPLE_WINDOW) -> None:
        self.min_samples = max(1, int(min_samples))
        self.window = max(1, int(window))
        self._samples: dict[str, deque[int]] = defaultdict(lambda: deque(maxlen=self.window))
        self._templates: dict[str, int] = {}

    def observe(
        self, host: str, content_length: int | None, content_type: str = ""
    ) -> str | None:
        """Record one response's length when it is not believed media; verdict or None."""
        key = (host or "").lower()
        if content_length is None or int(content_length) <= 0 or is_media_type(content_type):
            return self.verdict(key)
        samples = self._samples[key]
        samples.append(int(content_length))
        if key in self._templates:
            return GENERATOR_TEMPLATE
        if len(samples) >= self.min_samples and len(set(samples)) == 1:
            self._templates[key] = samples[-1]
            return GENERATOR_TEMPLATE
        if len(samples) >= self.min_samples:
            return REAL_404
        return None

    def verdict(self, host: str) -> str | None:
        key = (host or "").lower()
        if key in self._templates:
            return GENERATOR_TEMPLATE
        samples = self._samples.get(key)
        if samples is None or len(samples) < self.min_samples:
            return None
        return GENERATOR_TEMPLATE if len(set(samples)) == 1 else REAL_404

    def template_length(self, host: str) -> int | None:
        return self._templates.get((host or "").lower())

    def is_soft(self, host: str, status: int, size: int | None) -> bool:
        """Whether a response is the host's not-found page rather than content.

        A 206 is compared too, but only for a response shorter than a full probe:
        a real media file always answers a range request with the whole probe.
        """
        template = self.template_length(host)
        if template is None or size is None or status not in (200, 206):
            return False
        length = int(size)
        return length == template and (status == 200 or length < PROBE_SIZE)


@dataclass
class Prober:
    """Validate one URL at a time, metered, with a soft-404 memory per host."""

    governor: Governor | None = None
    targets: dict | None = None
    transport: Transport | None = None
    # M-53: the probe posture is a choice, not a constant. The default keeps
    # passing the CDN's handshake checks; an operator who wants a different
    # (or plainly honest) posture names it by env.
    fingerprint: Fingerprint = field(default_factory=lambda: preset(
        os.environ.get("SCRAPER_PROBER_PRESET", "chrome131")))
    referer: str | None = None
    soft404: Soft404Learner = field(default_factory=Soft404Learner)

    def probe(self, url: str) -> ProbeResult:
        """HEAD for a declared length, then one ranged read. Never the file."""
        guard(url, self.targets)
        host = (urlsplit(url).hostname or "").lower()
        if self.governor is not None:
            self.governor.acquire(host, PROBE)
        head = self._send(url, "HEAD")
        verdict = self._judge(url, host, head, HEAD_LENGTH)
        if verdict is not None:
            return verdict
        if self.governor is not None:
            self.governor.acquire(host, BYTES, cost=PROBE_SIZE)
        ranged = self._send(url, "GET", use_range=True)
        return self._judge(url, host, ranged, RANGE_206) or self._dead(url, EMPTY)

    def _judge(
        self, url: str, host: str, response: ProbeResponse, ok_strategy: str
    ) -> ProbeResult | None:
        """A verdict, or None when the next stage is what settles it."""
        status = int(response.status)
        if status == 404:
            return self._dead(url, NOT_FOUND)
        if status == 403:
            return self._dead(url, HOTLINK_REFUSED)
        if status == 429:
            return ProbeResult(
                url=url,
                alive=False,
                size=0,
                strategy=RATE_LIMITED,
                retry_after=response.retry_after,
                soft404=self.soft404.verdict(host),
            )
        if status in (200, 206):
            self.soft404.observe(host, response.content_length, response.content_type)
            size = max(int(response.content_length or 0), int(response.body_len or 0))
            if self.soft404.is_soft(host, status, size):
                return self._dead(url, SOFT_404)
            if size > 0:
                return ProbeResult(
                    url=url,
                    alive=True,
                    size=size,
                    strategy=ok_strategy,
                    soft404=self.soft404.verdict(host),
                )
            return None
        if status == 0:
            return self._dead(url, TRANSPORT_ERROR)
        return self._dead(url, f"http-{status}")

    def _dead(self, url: str, strategy: str) -> ProbeResult:
        host = (urlsplit(url).hostname or "").lower()
        return ProbeResult(
            url=url, alive=False, size=0, strategy=strategy, soft404=self.soft404.verdict(host)
        )

    def _send(self, url: str, method: str, use_range: bool = False) -> ProbeResponse:
        pairs = list(self.fingerprint.headers(self.referer))
        if use_range:
            pairs.append(("Range", f"bytes=0-{PROBE_SIZE - 1}"))
        ordered = order_headers(pairs)
        if self.transport is not None:
            return self.transport(url, method, ordered)
        try:
            return http_transport(url, method, ordered, targets=self.targets)
        except TransportError:
            # The verdict vocabulary keeps a dead transport a value, so a probe
            # of an unreachable candidate reads as transport-error, not a crash.
            return ProbeResponse(status=0)


def is_media_type(content_type: str) -> bool:
    """Whether a declared content type is believed to be media (empty is not)."""
    kind = (content_type or "").split(";", 1)[0].strip().lower()
    if not kind:
        return False
    if kind.startswith(("video/", "audio/", "image/")):
        return True
    return kind in {
        "application/octet-stream",
        "application/dash+xml",
        "application/vnd.apple.mpegurl",
        "application/x-mpegurl",
    }


def http_transport(
    url: str,
    method: str,
    headers: list[tuple[str, str]],
    targets: dict | None = None,
    read_limit: int = PROBE_SIZE,
) -> ProbeResponse:
    """The default transport: widepipe's, so redirects cannot leave the allowlist.

    Header order is what :func:`~scraper.core.fingerprints.order_headers` decided;
    the confined transport re-cases names but sends what it is given, and an
    operator's own curl_cffi client can be injected in place of this function.

    The body read is capped at one probe window: a host that ignores our
    ``Range:`` and answers 200 with the whole file must not be able to make a
    probe buffer the file. An HTTP status comes back as a value, which is what
    :meth:`Prober._judge` wants; a refused redirect is a RedirectRefused and
    propagates, because leaving scope is a denial, not a transport error.
    """
    status, response_headers, body = confined_request(
        method,
        url,
        headers=dict(headers),
        timeout=15.0,
        is_allowed=redirect_allower(targets),
        read_limit=read_limit,
    )
    return ProbeResponse(
        status=int(status),
        content_length=_header_number(response_headers, "Content-Length"),
        body_len=len(body),
        content_type=str(response_headers.get("Content-Type") or ""),
        retry_after=_header_number(response_headers, "Retry-After"),
        content_range=str(response_headers.get("Content-Range") or ""),
    )


def _header_number(headers: object, name: str) -> int | None:
    """An integer header, or None when it is absent or not a number."""
    try:
        raw = headers.get(name)  # type: ignore[union-attr]
    except AttributeError:
        return None
    if raw is None:
        return None
    try:
        return int(str(raw).strip())
    except ValueError:
        return None
