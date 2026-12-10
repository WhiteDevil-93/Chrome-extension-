"""Auth — token handshake, Origin validation, one-shot pairing nonce.

Design doc: hub-design.md §H4 + §H6.
- Shared-secret token (0600 perms in config.json), presented on every request.
- Origin validation: browser-supplied `Origin: chrome-extension://<id>` — with or
  without the trailing slash Chrome sometimes omits; both style are canonicalised
  before comparison. Requests without an extension origin get 403 (front-runner guard).
- CORS validated preflight — echoed never `*`, Allow-Headers Authorization, Content-Type.
- Rate limit 10/min applies ONLY to /pair (unauthenticated path); paired
  token traffic is exempt.
- Pairing nonce: one-shot, rotates on every /pair attempt.
"""

from __future__ import annotations

import re
import secrets
import time
from collections import deque
from typing import Optional

# M-09: the Gecko build pairs too — moz-extension:// UUIDs are extension
# origins like any other. Chrome keeps the [a-p]{32} form.
_ORIGIN_RE = re.compile(
    r"^(?:chrome-extension://[a-p]{32}"
    r"|moz-extension://[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/?$"
)


def canonical_origin(origin: Optional[str]) -> Optional[str]:
    """One shape for comparison: Chrome serialises the origin both with and
    without a trailing slash depending on surface, so both sides of a comparison
    go through here. The echo to CORS still uses the request's exact bytes."""
    if not origin:
        return None
    return origin.rstrip("/") + "/"


def new_nonce() -> str:
    return secrets.token_urlsafe(12)


def new_token() -> str:
    return secrets.token_urlsafe(32)


class AuthManager:
    def __init__(self, token: str, paired_origin: Optional[str] = None, nonce: Optional[str] = None,
                 paired_origins: Optional[list] = None, self_origins: Optional[list] = None):
        self.token = token
        self.paired_origin = paired_origin
        # The console the hub serves itself posts same-origin, and a browser
        # always carries Origin on a POST. A foreign page cannot forge the
        # hub's own origin (the browser sets it from the page's origin), so
        # accepting it costs nothing the token did not already gate.
        self.self_origins = {canonical_origin(o) for o in (self_origins or []) if o}
        # One hub can serve several paired clients: a Chrome extension and a
        # Firefox/Tor Browser one at once. The old single paired_origin was
        # overwritten by whichever client paired last, 403'ing the others on
        # every later route — so the accepted set is cumulative.
        self.paired_origins = set()
        for candidate in ([paired_origin] if paired_origin else []) + list(paired_origins or []):
            if candidate:
                self.paired_origins.add(canonical_origin(candidate))
        self.nonce = nonce or new_nonce()
        self._rate_window: deque[float] = deque()
        self._rate_limit = 10
        self._rate_window_sec = 60.0

    # ------------------------------------------------------------ token

    def check_token(self, auth_header: Optional[str]) -> bool:
        if not auth_header:
            return False
        m = re.match(r"^Bearer\s+(.+)$", auth_header.strip(), re.IGNORECASE)
        if not m:
            return False
        provided = m.group(1).strip()
        # constant-time comparison
        import hmac

        return hmac.compare_digest(provided, self.token)

    # ------------------------------------------------------------ origin

    def is_chrome_extension_origin(self, origin: Optional[str]) -> bool:
        """An extension origin on either engine: chrome-extension://[a-p]{32}
        or moz-extension:// UUID (M-09 — the Gecko build pairs too)."""
        return bool(origin) and bool(_ORIGIN_RE.match(origin))

    def check_origin(self, origin: Optional[str]) -> bool:
        """Validated against the recorded paired origins. Before any pairing,
        any chrome-extension:// origin is accepted (the nonce is the gate).
        Both sides are canonicalised so a slash the surface omitted cannot 403.
        The hub's own origin joins the set: the console it serves posts
        same-origin, and that is the one origin a foreign page cannot forge."""
        if not origin:
            return False
        if self.is_chrome_extension_origin(origin):
            if not self.paired_origins:
                return True
            return canonical_origin(origin) in self.paired_origins
        return canonical_origin(origin) in self.self_origins

    def is_paired_origin(self, origin: Optional[str]) -> bool:
        """True when this origin completed the handshake at least once.

        NOT a pairing credential: the set is used for CORS echoing only.
        Origin is a self-asserted header any local process can set, so a
        paired origin still needs the one-shot nonce to (re-)pair — see the
        /pair handler and test_pair_nonce_is_single_use_and_rate_limited.
        """
        return bool(origin) and canonical_origin(origin) in self.paired_origins

    def record_paired_origin(self, origin: Optional[str]) -> None:
        if self.is_chrome_extension_origin(origin):
            canonical = canonical_origin(origin)
            self.paired_origins.add(canonical)
            self.paired_origin = canonical

    # ------------------------------------------------------------ nonce

    def current_nonce(self) -> str:
        return self.nonce

    def check_nonce(self, value: Optional[str]) -> bool:
        """One-shot: match + burn + rotate. Returns True only on match."""
        import hmac

        if value and hmac.compare_digest(value, self.nonce):
            self.nonce = new_nonce()
            return True
        # rotate on every attempt — a captured nonce is valid for one handshake
        self.nonce = new_nonce()
        return False

    def rotate_nonce(self) -> str:
        self.nonce = new_nonce()
        return self.nonce

    # ------------------------------------------------------------ rate limit

    def allow_pair(self) -> bool:
        """10 handshake attempts/min — only unauthenticated paths."""
        now = time.time()
        while self._rate_window and now - self._rate_window[0] > self._rate_window_sec:
            self._rate_window.popleft()
        if len(self._rate_window) >= self._rate_limit:
            return False
        self._rate_window.append(now)
        return True
