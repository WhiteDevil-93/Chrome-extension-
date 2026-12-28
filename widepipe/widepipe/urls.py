"""Licence-URL templating and service-certificate fetch.

Both are optional, allowlist-gated, and default to disabled. A template is a
plain str.format() over a small, explicit variable set — never an arbitrary
expression, so a TOML edit cannot smuggle code or a foreign origin through.
"""

from __future__ import annotations

from urllib.parse import quote, urlsplit
from uuid import UUID

from ._http import request
from .classify import classify_http
from .guardrails import redact
from .targets import assert_allowed, redirect_allower


class UrlError(RuntimeError):
    pass


_ALLOWED_FIELDS = {"kid", "kid_hex", "manifest_url", "origin", "session_id"}


def render_licence_url(template: str, *, kid: UUID, manifest_url: str,
                       session_id: str = "", targets: dict | None = None) -> str:
    if not template:
        raise UrlError("no licence URL template configured in targets.toml")
    origin = f"{urlsplit(manifest_url).scheme}://{urlsplit(manifest_url).netloc}"
    values = {
        "kid": quote(str(kid), safe=""),
        "kid_hex": quote(kid.hex, safe=""),
        "manifest_url": quote(manifest_url, safe=""),
        # An origin may be the template's base URL. Keep its scheme/host
        # delimiters, but encode query delimiters and other unsafe characters.
        "origin": quote(origin, safe="://[]"),
        "session_id": quote(session_id, safe=""),
    }
    # Reject any field outside the allowlist before formatting.
    import string
    fields = {name for _, name, _, _ in string.Formatter().parse(template) if name}
    unknown = fields - _ALLOWED_FIELDS
    if unknown:
        raise UrlError(f"unsupported licence URL fields: {sorted(unknown)}")
    try:
        rendered = template.format(**values)
    except (KeyError, ValueError, IndexError) as error:
        raise UrlError(f"invalid licence URL template: {error}") from error
    # The rendered destination still has to pass the allowlist.
    assert_allowed(rendered, targets)
    return rendered


def fetch_service_certificate(url: str, targets: dict | None = None,
                              headers: dict | None = None) -> bytes:
    """Fetch a service certificate for privacy-mode challenges.

    This is a plain GET against an allowlisted origin. Core does not parse,
    verify, or use the certificate cryptographically; it is passed through
    AcquireContext to the operator's plugin.
    """
    assert_allowed(url, targets)
    status, response_headers, body = request("GET", url, headers=headers or {},
                                           is_allowed=redirect_allower(targets))
    verdict = classify_http(status, response_headers.get("Content-Type", ""), body)
    if verdict.stop or status != 200 or not body:
        raise UrlError(f"service certificate refused: {verdict.kind} ({status})")
    return body


def describe(url: str) -> str:
    """Origin + path only, for logs. Signed query strings are dropped."""
    return redact(url)
