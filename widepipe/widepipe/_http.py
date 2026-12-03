"""Minimal stdlib HTTP helper. No third-party runtime dependencies.

All outbound requests are recorded (with credentials redacted) so the harness
can assert that nothing was sent to a decoy or foreign endpoint.

Redirects are allowlist-confined: a redirect is an implicit second request,
and it is refused when it leaves the allowlist just like any other URL.
The allowlist itself is NOT imported here — the caller injects the predicate,
which keeps this layer ignorant of toml loading and of which targets the
operator configured.
"""

from __future__ import annotations

import urllib.error
import urllib.request

from .guardrails import redact
from .targets import RedirectRefused

REQUEST_LOG: list[dict] = []


class TransportError(RuntimeError):
    pass


def _refuse_all(_url: str) -> bool:
    """Conservative default: no destination survives an unlisted redirect."""
    return False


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
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def request(method: str, url: str, headers: dict | None = None,
            body: bytes | None = None, timeout: float = 5.0,
            is_allowed=None, read_limit: int | None = None):
    """Return (status, headers_dict, body_bytes). HTTP errors are values, not
    exceptions: the classification ladder needs the status, not a traceback.

    `is_allowed` is an optional callable url -> bool used to confine
    redirects. When omitted, every redirect is refused (fail closed).

    `read_limit` caps how many bytes are buffered. A caller that is sampling a
    response — a probe, a robots.txt — cannot afford to buffer whatever a host
    decides to send back, so the cap is applied here rather than trusting the
    server to honour a Range header. Omitted means read the whole body.
    """
    if is_allowed is None:
        is_allowed = _refuse_all

    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    REQUEST_LOG.append({
        "method": method,
        "url": redact(url),
        "headers": {k: redact(v) for k, v in (headers or {}).items()},
    })

    handler = ConfiningRedirectHandler(is_allowed)
    opener = urllib.request.build_opener(handler)
    try:
        with opener.open(req, timeout=timeout) as response:
            return response.status, dict(response.headers), _read(response, read_limit)
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), _read(error, read_limit)
    except urllib.error.URLError as error:
        raise TransportError(f"transport failure for {redact(url)}: {error.reason}") from error


def _read(response, read_limit: int | None) -> bytes:
    if read_limit is None:
        return response.read()
    return response.read(int(read_limit))


def clear_log() -> None:
    REQUEST_LOG.clear()
