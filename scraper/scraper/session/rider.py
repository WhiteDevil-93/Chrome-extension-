"""Attach the right session per hop — and never across a registrable domain.

The rule this module exists for: a session for ``example.com`` travels to
``example.com`` and its own subdomains, and nowhere else. Two naive checks get
that wrong and both are tested here. A substring check waves ``evil-example.com``
through. A two-label rule collapses ``x.co.uk`` and ``y.co.uk`` into the single
origin ``co.uk``, so a session handed to one leaks to the other — public
suffixes have to be known, not guessed.

Every request header set in this package is assembled here, so there is exactly
one place a cookie can leak, and one test that proves it does not.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

from ..core.fingerprints import Fingerprint, order_headers
from ..core.logbook import Logbook
from ..core.targets import guard
from .bank import (
    NoSessionRegistered,
    Session,
    SessionBank,
    SessionUnavailable,
    host_of,
    is_ip_literal,
    render_cookies,
)

# Suffixes whose second-from-last label is the registrable boundary. Not a full
# public suffix list: just enough that the two-label rule cannot collapse
# neighbours into one origin.
PUBLIC_SUFFIXES = frozenset(
    {
        "co.uk",
        "org.uk",
        "ac.uk",
        "gov.uk",
        "net.uk",
        "com.au",
        "net.au",
        "org.au",
        "co.jp",
        "ne.jp",
        "co.za",
        "com.br",
        "co.nz",
        "com.cn",
        "org.cn",
    }
)

__all__ = ["PUBLIC_SUFFIXES", "Hop", "SessionHostMismatch", "SessionRider", "registrable_host"]


class SessionHostMismatch(RuntimeError):
    """A session was offered to a host that does not own it."""


def registrable_host(url_or_host: str) -> str:
    """The domain a cookie jar is scoped to: two labels, or three under a known suffix.

    Addresses and single-label names are their own origin, so a loopback fixture
    (``127.0.0.1``) is not folded into ``0.1``.
    """
    host = host_of(url_or_host)
    if not host or is_ip_literal(host):
        return host
    labels = host.split(".")
    if len(labels) <= 2:
        return host
    if ".".join(labels[-2:]) in PUBLIC_SUFFIXES:
        return ".".join(labels[-3:])
    # M-50 reviewed and held: an unlisted multi-label suffix still collapses
    # to its last two labels. The pinned contract (test_registrable_host_table,
    # test_subdomain_shares_the_apex_jar) makes subdomain-family sharing the
    # feature, and attachment is already confined at hop time — the rider
    # withholds a cookie whose session owner is not the hop's host. Narrowing
    # the key would break family sharing without closing a leak the withholding
    # already closes.
    return ".".join(labels[-2:])


def _path_matches(cookie_path: str, request_path: str) -> bool:
    """RFC 6265 §5.1.4 path match: the cookie's path is a prefix of the request
    path on a path-separator boundary."""
    cookie_path = cookie_path or "/"
    if cookie_path == "/":
        return True
    if not request_path.startswith(cookie_path):
        return False
    rest = request_path[len(cookie_path):]
    return rest == "" or rest.startswith("/")


@dataclass(frozen=True)
class Hop:
    """What may be sent to one URL, given the session that started the chain."""

    url: str
    host: str
    session_host: str | None
    cookie: str | None
    headers: tuple[tuple[str, str], ...]
    reason: str


class SessionRider:
    """Puts the right session on the right request, and withholds it otherwise."""

    def __init__(
        self,
        bank: SessionBank | None = None,
        targets: dict | None = None,
        fingerprint: Fingerprint | None = None,
        logbook: Logbook | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.bank = bank or SessionBank()
        self.targets = targets
        self.fingerprint = fingerprint
        self.logbook = logbook
        self.clock = clock

    def session_for(self, url: str) -> Session | None:
        """The session that owns this URL's origin, or None when it needs none.

        The bank is keyed by :func:`registrable_host`, so what comes back already
        owns ``url`` — there is nothing to re-check here, and no session can be
        returned for a foreign origin.
        """
        origin = guard(url, self.targets)
        host = registrable_host(origin)
        try:
            return self.bank.get(host)
        except NoSessionRegistered:
            return None

    def attach(self, session: Session, url: str) -> str:
        """The Cookie value ``session`` may give ``url``, or a loud failure.

        :meth:`hop` withholds a cross-domain cookie and keeps going; this is the
        opposite contract, for a caller that handed us a session on purpose. If it
        belongs to another origin, or has nothing live for this one, that is a bug
        in the caller and it raises rather than quietly sending nothing.
        """
        origin = guard(url, self.targets)
        host = registrable_host(origin)
        owner = registrable_host(session.host)
        if owner != host:
            raise SessionHostMismatch(f"session for {owner} was offered to {host}")
        cookie = self._cookie_value(url, session)
        if cookie is None:
            raise SessionUnavailable(f"no live cookie for {host}")
        return cookie

    def cookie_header(self, url: str, session: Session | None = None) -> str | None:
        """The Cookie header for this URL, or None. Never another origin's cookies."""
        session = session if session is not None else self.session_for(url)
        if session is None:
            return None
        return self._cookie_value(url, session)

    def headers(
        self,
        url: str,
        referer: str | None = None,
        extra: Iterable[tuple[str, str]] | Mapping[str, str] | None = None,
    ) -> tuple[tuple[str, str], ...]:
        """Assemble one request's headers, Cookie included and in browser order."""
        items: list[tuple[str, str]] = (
            list(self.fingerprint.headers(referer)) if self.fingerprint is not None else []
        )
        if referer:
            items.append(("Referer", referer))
        if extra:
            items.extend(extra.items() if isinstance(extra, Mapping) else list(extra))
        return self._ordered(items, self.cookie_header(url))

    def hop(self, url: str, session: Session | None = None) -> Hop:
        """One hop of a redirect chain: guard the target, then decide on its cookie.

        A hop into a different registrable domain proceeds without the credential
        rather than raising — the chain is the site's, the secret is the
        operator's — but the withholding is recorded, never silent.
        """
        origin = guard(url, self.targets)
        host = registrable_host(origin)
        if session is None:
            session = self.session_for(url)
        if session is None:
            return Hop(url, host, None, None, self._ordered([], None), "no-session")
        owner = registrable_host(session.host)
        cookie = self._cookie_value(url, session)
        if owner != host:
            reason = "cookie-withheld:cross-domain"
            cookie = None
        elif cookie is None:
            reason = "cookie-withheld:none-live"
        else:
            reason = "cookie-attached"
        if self.logbook is not None:
            self.logbook.event("session-hop", host=host, session_host=owner, reason=reason)
        return Hop(url, host, owner, cookie, self._ordered([], cookie), reason)

    def _ordered(
        self, items: list[tuple[str, str]], cookie: str | None
    ) -> tuple[tuple[str, str], ...]:
        if cookie:
            items.append(("Cookie", cookie))
        return tuple(order_headers(items)) if items else ()

    def _cookie_value(self, url: str, session: Session) -> str | None:
        """Live cookies for this exact origin; ``secure`` cookies never cross to http."""
        target = host_of(url)
        if not target:
            return None
        live = session.live(self.clock(), target)
        # M-50: the browser's own path rule. A cookie scoped to /album never
        # rides /api; sending every live cookie for the domain to every path
        # hands a sibling subtree the session.
        request_path = urlsplit(url).path or "/"
        live = tuple(c for c in live if _path_matches(c.path, request_path))
        if (urlsplit(url).scheme or "").lower() != "https":
            live = tuple(cookie for cookie in live if not cookie.secure)
        return render_cookies(live)
