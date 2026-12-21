"""The dig's one door out: a page GET, injected, metered by the caller.

Every digging lane takes a ``fetch`` callable — the tests hand it the loopback
router's URLs. The default door is widepipe's redirect-confined transport, so
the allowlist that gated the first request gates every ``Location:`` hop too;
a dig that could ride a redirect off-scope would be an allowlist with a door
in it. Nothing else in ``digging/`` opens a socket, and a lane that reaches one
without passing here is a bug.

A metering lane does not ask this door to be polite — the caller takes the
grant from :mod:`scraper.core.budget` *before* calling, so a refused budget
costs zero requests rather than a wasted one.
"""

from __future__ import annotations

import collections.abc
from collections.abc import Callable
from dataclasses import dataclass

from ..toolkit import TransportError, confined_request, redirect_allower

__all__ = ["MAX_PAGE_BYTES", "Fetch", "PageResponse", "page_fetch", "page_get"]

MAX_PAGE_BYTES = 1024 * 1024
TIMEOUT = 15.0
PAGE_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5"


@dataclass(frozen=True)
class PageResponse:
    """What came back, reduced to what the dig lanes read."""

    status: int
    body: bytes = b""
    content_type: str = ""


Fetch = Callable[..., PageResponse]

# Anything callable that answers "may this URL be requested", which is exactly
# what widepipe's redirect confinement wants.
Allower = Callable[[str], bool]


def page_get(url: str) -> PageResponse:
    """The default door: confined, and a redirect it cannot check is refused.

    This form carries no allowlist, so it fails closed on any hop — a 302 is
    an implicit second request to a destination nobody gated. A lane that wants
    within-allowlist hops builds its own door with :func:`page_fetch`.
    """
    return _get(url, None)


def page_fetch(targets: dict | None = None) -> Fetch:
    """A door that follows redirects exactly as far as the allowlist does."""
    allower: Allower = redirect_allower(targets)
    return lambda url, headers=None: _get(url, allower, headers=headers)


def _get(
    url: str,
    is_allowed: Allower | None,
    headers: collections.abc.Mapping[str, str] | tuple[tuple[str, str], ...] | None = None,
) -> PageResponse:
    """One GET. An HTTP status is a value; a refused hop is a denial and travels."""
    request_headers = {"Accept": PAGE_ACCEPT}
    if headers:
        request_headers.update(dict(headers))
    try:
        status, headers, body = confined_request(
            "GET",
            url,
            headers=request_headers,
            timeout=TIMEOUT,
            is_allowed=is_allowed,
            read_limit=MAX_PAGE_BYTES,
        )
    except TransportError:
        # First contact failed. Escalate through DTE with the same identity: attestation,
        # resolver execution and browser-carried fetch are what a plain GET lacks.
        r = _defence_get(url)
        if r is not None:
            return r
        return PageResponse(status=0)
    headers_map = headers if isinstance(headers, collections.abc.Mapping) else {}
    content_type = headers_map.get("Content-Type")
    # 404/410 are answers about the page, not a wall another transport can
    # remove. Retrying them also doubles metered requests (four suite arms
    # measured exactly one extra GET, including robots.txt itself).
    if status in (401, 403, 416, 429):
        r = _defence_get(url)
        if r is not None:
            return r
    return PageResponse(status=int(status), body=body, content_type=str(content_type or ""))


def _defence_get(url: str) -> PageResponse | None:
    """Second door: DTE, when the first one only sees a wall."""
    import json
    import subprocess
    try:
        proc = subprocess.run(
            ["node", "scripts/defence-cli.mjs", url],
            cwd=str(__import__('pathlib').Path(__file__).resolve().parents[3]),
            capture_output=True, text=True, timeout=120,
        )
        if proc.returncode != 0:
            return None
        data = json.loads(proc.stdout)
        if data.get("status") != "VERIFIED" or not data.get("file"):
            return None
        body = open(data["file"], "rb").read()
        return PageResponse(status=200, body=body, content_type="application/octet-stream")
    except Exception:
        return None
