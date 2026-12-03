"""The login wall, named — and never head-butted.

A 401, a redirect to a login path, or a 200 whose text asks for a sign-in are
the same event to a discovery engine: this origin wants a session the operator
may already have in their browser. The portal says *which* session would clear
the wall and stops there. It does not re-request, because a blind retry against
a paywall costs the target a request and earns the same wall back — every
verdict this module can produce carries ``retry=False``.

Naming the session is the whole product: ``media.test`` tells the operator
exactly what to import, and whether the bank already holds something for it.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass

from ..core.logbook import Logbook
from ..core.targets import guard
from .bank import SessionBank
from .rider import registrable_host

__all__ = ["LOGIN_MARKERS", "Portal", "Verdict"]

# Page text that means "you are not logged in", not "this does not exist".
LOGIN_MARKERS = (
    "please log in",
    "please sign in",
    "log in to continue",
    "sign in to continue",
    "log in required",
    "sign in required",
    "login required",
    "members only",
    "members area",
    "subscription required",
    "subscribe to watch",
    "age verification required",
)
PASSWORD_FIELD_RE = re.compile(r"<[^>]+type\s*=\s*[\"']?password", re.IGNORECASE)
LOGIN_PATH_RE = re.compile(r"(login|log-in|signin|sign-in|sign_in|authenticate)", re.IGNORECASE)


@dataclass(frozen=True)
class Verdict:
    """What a response means, and what to do about it (which is: nothing yet)."""

    needs_session: bool
    host: str
    has_session: bool
    retry: bool
    reason: str

    def describe(self) -> str:
        """The operator-facing line: the session is named in both directions."""
        if not self.needs_session:
            return f"{self.host}: no login wall ({self.reason})"
        if self.has_session:
            return (
                f"{self.host}: needs a login you HAVE — session '{self.host}' is present but was "
                f"refused ({self.reason}); check its health, do not retry"
            )
        return (
            f"{self.host}: missing session '{self.host}' ({self.reason}); import it from your "
            "browser, do not retry"
        )


class Portal:
    """Classifies a response as a wall or not, naming the session it wants."""

    def __init__(
        self,
        bank: SessionBank | None = None,
        targets: dict | None = None,
        logbook: Logbook | None = None,
    ) -> None:
        self.bank = bank or SessionBank()
        self.targets = targets
        self.logbook = logbook

    def classify(
        self,
        url: str,
        status: int = 200,
        headers: Mapping[str, str] | None = None,
        body: str | bytes = "",
    ) -> Verdict:
        """Read the response the caller already has. This method sends nothing."""
        origin = guard(url, self.targets)
        host = registrable_host(origin)
        has = bool(self.bank.has(host))
        signal = self._signal(status, headers or {}, body)
        if signal is None:
            verdict = Verdict(False, host, has, False, "no-login-wall")
        else:
            verdict = Verdict(True, host, has, False, f"login-wall:{signal}:{host}")
        if self.logbook is not None:
            self.logbook.event(
                "portal",
                host=host,
                status=int(status),
                needs_session=verdict.needs_session,
                has_session=has,
                retry=verdict.retry,
                reason=verdict.reason,
            )
        return verdict

    @staticmethod
    def _signal(status: int, headers: Mapping[str, str], body: str | bytes) -> str | None:
        """The wall's shape, or None when this response is not a wall."""
        flat = {str(name).lower(): value for name, value in headers.items()}
        if status == 401:
            return "http-401"
        if status == 403:
            return "http-403"
        if status in (301, 302, 303, 307, 308):
            location = str(flat.get("location") or "")
            return "redirect-login" if LOGIN_PATH_RE.search(location) else None
        if "www-authenticate" in flat:
            return "www-authenticate"
        if status == 200:
            text = _as_text(body).lower()
            for marker in LOGIN_MARKERS:
                if marker in text:
                    return "page-marker"
            if PASSWORD_FIELD_RE.search(text):
                return "password-form"
        return None


def _as_text(body: str | bytes) -> str:
    if isinstance(body, bytes):
        return body.decode("utf-8", errors="replace")
    return str(body)
