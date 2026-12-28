"""Minimal stdlib HTTP helper. No third-party runtime dependencies.

All outbound requests are recorded (with credentials redacted) so the harness
can assert that nothing was sent to a decoy or foreign endpoint.

Redirects are allowlist-confined: a redirect is an implicit second request,
and it is refused when it leaves the allowlist just like any other URL.
The allowlist itself is NOT imported here — the caller injects the predicate,
which keeps this layer ignorant of toml loading and of which targets the
operator configured.

Every entry records where the request left from under "via": "direct" or the
masked proxy identity, so a log line distinguishes a plain dial from one that
travelled through a SOCKS5 route (see _socks).
"""

from __future__ import annotations

import http.client
import threading
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from ._socks import (
    SocksError,
    SocksHTTPHandler,
    SocksHTTPSHandler,
    resolve_route,
)
from .guardrails import redact
from .targets import RedirectRefused

REQUEST_LOG: list[dict] = []
# M-102: the ring is module state touched from every transport call; the lock
# makes append-and-trim one atomic step instead of a race on the slice.
_REQUEST_LOG_LOCK = threading.Lock()
# M-64: the request log is a ring, not a lake — an unbounded list of redacted
# rows is still an unbounded write per fetch.
REQUEST_LOG_CAP = 500


class TransportError(RuntimeError):
    pass


def _refuse_all(_url: str) -> bool:
    """Conservative default: no destination survives an unlisted redirect."""
    return False


def _origin(url: str) -> tuple[str, str, int]:
    split = urlsplit(url)
    scheme = (split.scheme or "http").lower()
    port = split.port or (443 if scheme == "https" else 80)
    return scheme, (split.hostname or "").lower(), port


def _strip_cross_origin_credentials(request, source: str, destination: str) -> None:
    if _origin(source) == _origin(destination):
        return
    for jar in (request.headers, request.unredirected_hdrs):
        for name in list(jar):
            if name.lower() in ("cookie", "authorization", "proxy-authorization"):
                del jar[name]


class ConfiningRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow redirects only to allowlisted destinations, failing closed.

    Every redirect refusal is a RedirectRefused (a TargetDenied subclass) so
    callers that hit the except-ladder see one classified denial type. The
    refusal message carries the full prior chain, credential values redacted.
    """

    def __init__(self, is_allowed):
        super().__init__()
        self._is_allowed = is_allowed
        self._chain: list[tuple[str, str]] = []

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not self._is_allowed(newurl):
            chain = " -> ".join(
                f"{redact(src)} -> {redact(dst)}" for src, dst in self._chain
            )
            message = (
                f"redirect refused ({code}): allowlist rejected {redact(newurl)} "
                f"from {redact(req.full_url)}"
            )
            if chain:
                message += f"; chain: {chain}"
            raise RedirectRefused(message)
        self._chain.append((req.full_url, newurl))
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None:
            _strip_cross_origin_credentials(redirected, req.full_url, newurl)
        return redirected


def request(method: str, url: str, headers: dict | None = None,
            body: bytes | None = None, timeout: float = 5.0,
            is_allowed=None, read_limit: int | None = None, *, via=None):
    """Return (status, headers_dict, body_bytes). HTTP errors are values, not
    exceptions: the classification ladder needs the status, not a traceback.

    `is_allowed` is an optional callable url -> bool used to confine
    redirects. When omitted, every redirect is refused (fail closed).

    `read_limit` caps how many bytes are buffered. A caller that is sampling a
    response — a probe, a robots.txt — cannot afford to buffer whatever a host
    decides to send back, so the cap is applied here rather than trusting the
    server to honour a Range header. Omitted means read the whole body.

    `via` overrides the SOCKS5 proxy taken from the environment. Routing is
    resolved before the request is logged, so an unroutable destination leaves
    the log empty — "refused" still means "nothing was sent".
    """
    if is_allowed is None:
        is_allowed = _refuse_all

    try:
        route_name, proxy = resolve_route(url, via)
    except SocksError as error:
        raise TransportError(f"transport failure for {redact(url)}: {error}") from error

    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    with _REQUEST_LOG_LOCK:
        REQUEST_LOG.append({
            "method": method,
            "url": redact(url),
            "headers": {k: redact(v) for k, v in (headers or {}).items()},
            "via": route_name,
        })
        if len(REQUEST_LOG) > REQUEST_LOG_CAP:
            del REQUEST_LOG[:len(REQUEST_LOG) - REQUEST_LOG_CAP]

    handlers = [ConfiningRedirectHandler(is_allowed)]
    if proxy is not None:
        # An empty ProxyHandler also suppresses urllib's own http_proxy reading,
        # which would otherwise treat a SOCKS URL as an HTTP proxy.
        handlers.extend([
            urllib.request.ProxyHandler({}),
            SocksHTTPHandler(proxy),
            SocksHTTPSHandler(proxy),
        ])
    opener = urllib.request.build_opener(*handlers)
    try:
        with opener.open(req, timeout=timeout) as response:
            return response.status, dict(response.headers), _read(response, read_limit)
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), _read(error, read_limit)
    except SocksError as error:
        raise TransportError(f"transport failure for {redact(url)}: {error}") from error
    except urllib.error.URLError as error:
        raise TransportError(f"transport failure for {redact(url)}: {error.reason}") from error
    except TimeoutError as error:
        raise TransportError(
            f"transport failure for {redact(url)}: timed out after {timeout}s") from error
    except http.client.HTTPException as error:
        raise TransportError(
            f"transport failure for {redact(url)}: response was not parseable "
            f"HTTP ({type(error).__name__}: {error})") from error


def _read(response, read_limit: int | None) -> bytes:
    if read_limit is None:
        return response.read()
    return response.read(int(read_limit))


def clear_log() -> None:
    with _REQUEST_LOG_LOCK:
        REQUEST_LOG.clear()
