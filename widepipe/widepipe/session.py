"""Session bootstrap — the hard rule: no valid session, no download.

Only an entitled session belonging to the operator may be used. The bootstrap
validates it against the target's own gate and aborts on 401/403, on a rate
limit, and on any transport failure. It never probes private IDs, never
substitutes another account's cookies, and never retries a denial.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from ._http import request
from .classify import ENTITLEMENT_DENIED, RATE_LIMITED, classify_http
from .targets import assert_allowed, auth_required_for, redirect_allower


class SessionError(RuntimeError):
    """Session validation failed. Any failure is terminal for this run."""


@dataclass(frozen=True)
class Session:
    origin: str
    cookie_header: str = ""
    auth_header: str = ""
    referer: str = ""
    # Set by the operator to assert they are entitled. A declaration is not
    # proof; the gate below still has to answer 200.
    entitled: bool = False
    extra: dict = field(default_factory=dict)

    def headers(self) -> dict:
        # Canonical fields win over case-variant extras; never emit two
        # Cookie/Authorization headers with different spellings.
        out = {key: value for key, value in (self.extra or {}).items()
               if key.lower() not in ("cookie", "authorization", "referer")}
        if self.cookie_header:
            out["Cookie"] = self.cookie_header
        if self.auth_header:
            out["Authorization"] = self.auth_header
        if self.referer:
            out["Referer"] = self.referer
        return out


@dataclass(frozen=True)
class ValidatedSession:
    session: Session
    origin: str
    gate_status: int


def bootstrap_session(session: Session, targets: dict | None = None,
                      gate_path: str = "/entitlement") -> ValidatedSession:
    """Validate against the target's own entitlement gate. Fail closed.

    An empty ``gate_path`` skips the probe: the caller's own requests (manifest
    fetch, licence POST) then carry the credential and are the gate. This is
    the mode a browser-driven exchange runs in — an arbitrary third-party
    origin has no ``/entitlement`` endpoint to probe.
    """
    origin = assert_allowed(session.origin, targets)
    if not session.entitled:
        raise SessionError("operator did not assert entitlement; refusing to run")
    headers = session.headers()
    if auth_required_for(session.origin, targets) and not any(
        k.lower() in ("cookie", "authorization") for k in headers
    ):
        raise SessionError("no session credential supplied; refusing to run")

    if gate_path:
        status, resp_headers, _ = request("GET", f"{origin}{gate_path}", headers=headers,
                                             is_allowed=redirect_allower(targets))
        verdict = classify_http(status, resp_headers.get("Content-Type", ""))
        if verdict.kind == ENTITLEMENT_DENIED:
            raise SessionError("session not entitled (401/403) — aborting, no download")
        if verdict.kind == RATE_LIMITED:
            raise SessionError("rate limited (429) — aborting, no retry storm")
        if status != 200:
            raise SessionError(f"entitlement gate returned {status} — aborting, no download")
    else:
        status = 0
    return ValidatedSession(session=session, origin=origin, gate_status=status)
