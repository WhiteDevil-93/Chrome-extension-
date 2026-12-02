"""Minimal stdlib HTTP helper. No third-party runtime dependencies.

All outbound requests are recorded (with credentials redacted) so the harness
can assert that nothing was sent to a decoy or foreign endpoint.
"""

from __future__ import annotations

import urllib.error
import urllib.request

from .guardrails import redact

REQUEST_LOG: list[dict] = []


class TransportError(RuntimeError):
    pass


def request(method: str, url: str, headers: dict | None = None,
            body: bytes | None = None, timeout: float = 5.0):
    """Return (status, headers_dict, body_bytes). HTTP errors are values, not
    exceptions: the classification ladder needs the status, not a traceback."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    REQUEST_LOG.append({
        "method": method,
        "url": redact(url),
        "headers": {k: redact(v) for k, v in (headers or {}).items()},
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()
    except urllib.error.URLError as error:
        raise TransportError(f"transport failure for {redact(url)}: {error.reason}") from error


def clear_log() -> None:
    REQUEST_LOG.clear()
