"""Failure classification for the extension ladder and hub auth.

The invariants this module exists to pin:
  * 401/403  -> entitlement denial; STOP, do not escalate into another account.
  * 429      -> rate limit, a distinct path with backoff; NOT an auth denial.
  * 404      -> missing resource. It is NOT proof of an expired signature.
  * 410      -> expired / gone signature; re-resolve the URL from the page.
  * 200 + non-media body -> payload mismatch, a different instrument again.

Misclassifying any of these turns a legitimate denial into a retry storm, or
turns a transient 404 into a "signature expired" re-resolve loop.
"""

from __future__ import annotations

from dataclasses import dataclass

OK = "ok"
ENTITLEMENT_DENIED = "entitlement-denied"
RATE_LIMITED = "rate-limited"
MISSING_RESOURCE = "missing-resource"
EXPIRED_SIGNATURE = "expired-signature"
TRANSPORT_ERROR = "transport-error"


@dataclass(frozen=True)
class Verdict:
    kind: str
    stop: bool
    retry: bool
    note: str


def classify_http(status: int, content_type: str = "", body: bytes = b"") -> Verdict:
    if status == 200:
        if content_type and "html" in content_type.lower() and not body.lstrip().startswith(b"<video"):
            return Verdict("payload-not-media", False, True, "200 carrying HTML: escalate, do not terminal-fail")
        return Verdict(OK, False, False, "")
    if status in (401, 403):
        return Verdict(ENTITLEMENT_DENIED, True, False, "authorization denial: abort, never re-probe")
    if status == 429:
        return Verdict(RATE_LIMITED, True, True, "rate limit: back off, do not treat as denial")
    if status == 404:
        return Verdict(MISSING_RESOURCE, True, False, "404 is a missing resource, not proof of an expired signature")
    if status == 410:
        return Verdict(EXPIRED_SIGNATURE, False, True, "signature gone: re-resolve from the owning page")
    if 500 <= status < 600:
        return Verdict(TRANSPORT_ERROR, False, True, "transient server failure")
    return Verdict(f"http-{status}", True, False, "unclassified status: fail closed")


def paywall_state(html: str) -> str:
    """Heuristic only. Absence of a marker is UNKNOWN, never FREE."""
    text = str(html or "")
    if len(text) < 10:
        return "unknown"
    if any(token in text.lower() for token in (
        "isaccessibleforfree", "paywall", "subscriber-only", "members-only", "premium-content"
    )):
        return "paywalled"
    return "unknown"
