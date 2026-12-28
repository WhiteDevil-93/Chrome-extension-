"""Where sessions come from, and whether they are still good.

A session is the cookie set the operator's real browser already holds for one
site. This bank reads it from a browser profile — through an import seam that
fails closed when the reader library is absent — or from a cookie file the
operator exported. Nothing here logs in, stores a password, or negotiates a
credential: a session we do not have is a named stop, never a guess.

Sources are registered per host and can be re-read, which is the whole of what a
heartbeat is: a fresh read of the same source, not a new credential. A session
ages on its TTL and, once it is merely old rather than dead, the heartbeat fires
before the next request needs it.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from importlib import util as _import_util
from pathlib import Path
from urllib.parse import urlsplit

_LOGGER = logging.getLogger(__name__)

__all__ = [
    "BrowserCookiesUnavailable",
    "Cookie",
    "MalformedCookieStore",
    "NoSessionRegistered",
    "Session",
    "SessionBank",
    "SessionUnavailable",
    "SessionUnhealthy",
    "browser_cookie3_available",
    "domain_matches",
    "host_of",
    "is_ip_literal",
    "load_browser_cookies",
    "parse_cookie_file",
    "parse_json_cookies",
    "parse_netscape",
    "render_cookies",
]

# The reader library is operator-side. It is never imported at module scope, so
# importing this package cannot fail because of it, and cannot succeed quietly
# either: the seam names it when it is wanted and absent.
READER_LIBRARY = "browser_cookie3"


class SessionUnavailable(RuntimeError):
    """No usable session for this host. Named and classified; fail closed."""


class NoSessionRegistered(SessionUnavailable):
    """The bank holds neither a session nor a source for this host."""


class SessionUnhealthy(SessionUnavailable):
    """A session exists but cannot be trusted for a request."""


class MalformedCookieStore(SessionUnavailable):
    """A cookie file was not in a shape this bank can read."""


class BrowserCookiesUnavailable(SessionUnavailable):
    """The browser-profile reader is not installed, so nothing can be imported."""


def host_of(url_or_host: str) -> str:
    """Lower-cased hostname of a URL, host, host:port, or ``//host/path`` — no port."""
    value = str(url_or_host).strip()
    if not value:
        return ""
    if value.startswith("//"):
        parsed = urlsplit(value)
    elif "://" in value:
        parsed = urlsplit(value)
    else:
        parsed = urlsplit(f"//{value}")
    try:
        host = parsed.hostname
    except ValueError:
        return ""
    return (host or "").lower().strip(".")


def is_ip_literal(host: str) -> bool:
    """Whether a host is an address rather than a name (registrable-domain rules skip it)."""
    try:
        ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    return True


def domain_matches(cookie_domain: str, host: str, host_only: bool = False) -> bool:
    """Match a cookie domain, respecting an exact host-only grant.

    Domain cookies cover the domain and its subdomains at a dot boundary.
    Host-only cookies cover only the exact host, never a sibling subdomain.
    """
    cookie_domain = host_of(cookie_domain).lstrip(".")
    host = host_of(host)
    if not cookie_domain or not host:
        return False
    if host == cookie_domain:
        return True
    if host_only:
        return False
    return host.endswith(cookie_domain) and host[-len(cookie_domain) - 1] == "."


def render_cookies(cookies: Iterable[Cookie]) -> str | None:
    """A Cookie header value, or None when there is nothing to send."""
    pairs = [f"{cookie.name}={cookie.value}" for cookie in cookies]
    return "; ".join(pairs) if pairs else None


@dataclass(frozen=True)
class Cookie:
    """One cookie, as a browser would store it."""

    name: str
    value: str
    domain: str
    path: str = "/"
    expires: float | None = None
    secure: bool = False
    # False preserves the original domain-cookie behavior for existing
    # callers. Parsers set this from hostOnly/domain_specified/tail-match.
    host_only: bool = False

    def live(self, now: float) -> bool:
        return self.expires is None or self.expires > now


@dataclass
class Session:
    """One site's cookies, with the time they were read and how long they count."""

    host: str
    cookies: tuple[Cookie, ...]
    acquired_at: float
    ttl: float
    source: str

    def age(self, now: float) -> float:
        return max(0.0, now - self.acquired_at)

    def expired(self, now: float) -> bool:
        return self.ttl > 0 and self.age(now) >= self.ttl

    def aging(self, now: float, fraction: float = 0.75) -> bool:
        """Old enough that the next request should refresh it, short of dead."""
        if self.ttl <= 0:
            return False
        return not self.expired(now) and self.age(now) >= self.ttl * max(0.0, min(1.0, fraction))

    def live(self, now: float, for_host: str | None = None) -> tuple[Cookie, ...]:
        target = host_of(for_host or self.host)
        return tuple(
            cookie
            for cookie in self.cookies
            if cookie.live(now)
            and domain_matches(cookie.domain, target, host_only=cookie.host_only)
        )

    def cookie_header(self, now: float, for_host: str | None = None) -> str:
        return render_cookies(self.live(now, for_host)) or ""


def default_health(session: Session, now: float) -> bool:
    """A session is healthy when at least one live cookie still covers its host."""
    return bool(session.live(now))


def _expiry_from(value: object) -> float | None:
    if value is None or value == "":
        return None
    try:
        seconds = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if seconds <= 0:
        return None
    return seconds


def _coerce(item: Cookie | dict) -> Cookie:
    if isinstance(item, Cookie):
        return item
    if not isinstance(item, dict):
        raise MalformedCookieStore(f"cookie entry must be a mapping, got {type(item).__name__}")
    name = str(item.get("name") or "")
    raw_domain = str(item.get("domain") or "")
    domain = host_of(raw_domain)
    if not name or not domain:
        raise MalformedCookieStore("cookie entry needs both name and domain")
    explicit_host_only = item.get("hostOnly", item.get("host_only"))
    host_only = (bool(explicit_host_only) if explicit_host_only is not None
                 else not raw_domain.startswith("."))
    return Cookie(
        name=name,
        value=str(item.get("value") or ""),
        domain=domain,
        path=str(item.get("path") or "/"),
        expires=_expiry_from(item.get("expires", item.get("expirationDate", item.get("expiry")))),
        secure=bool(item.get("secure", False)),
        host_only=host_only,
    )


def parse_netscape(text: str) -> list[Cookie]:
    """Netscape/curl cookie format, including ``#HttpOnly_`` prefixed lines."""
    out: list[Cookie] = []
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("#HttpOnly_"):
            line = line[len("#HttpOnly_") :].strip()
        if not line or line.startswith("#"):
            continue
        fields = line.split("\t")
        if len(fields) < 7:
            continue
        domain, tailmatch, path, secure, expiry, name = fields[:6]
        value = "\t".join(fields[6:])
        if not name or not host_of(domain):
            continue
        out.append(
            Cookie(
                name=name,
                value=value,
                domain=host_of(domain),
                path=path or "/",
                expires=_expiry_from(expiry),
                secure=secure.strip().upper() == "TRUE",
                host_only=tailmatch.strip().upper() != "TRUE",
            )
        )
    return out


def parse_json_cookies(text: str) -> list[Cookie]:
    """A bare list of cookies or a Playwright-style ``{"cookies": [...]}`` state."""
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise MalformedCookieStore(f"cookie store is not valid JSON: {exc}") from exc
    if isinstance(data, dict):
        data = data.get("cookies")
    if not isinstance(data, list):
        raise MalformedCookieStore('cookie store must be a list or {"cookies": [...]}')
    return [_coerce(item) for item in data if isinstance(item, dict)]


def parse_cookie_file(path: str | Path) -> list[Cookie]:
    """Read an exported cookie file, sniffing JSON against the Netscape format."""
    file_path = Path(path)
    text = file_path.read_text(encoding="utf-8", errors="replace")
    stripped = text.lstrip()
    if stripped.startswith(("{", "[")):
        return parse_json_cookies(text)
    return parse_netscape(text)


def browser_cookie3_available() -> bool:
    """Whether the operator has the profile reader installed (never imported here)."""
    return _import_util.find_spec(READER_LIBRARY) is not None


def _reader_module():
    try:
        import browser_cookie3  # noqa: PLC0415 - the seam: imported only when wanted
    except ImportError as exc:
        raise BrowserCookiesUnavailable(
            f"{READER_LIBRARY} is not installed: pip install {READER_LIBRARY} "
            "(the session bank fails closed rather than logging in for you)"
        ) from exc
    return browser_cookie3


def load_browser_cookies(browser: str, domain: str) -> list[Cookie]:
    """Import a named browser's cookies for one domain, through the seam."""
    module = _reader_module()
    try:
        reader = getattr(module, browser)
    except AttributeError:
        raise SessionUnavailable(
            f"{READER_LIBRARY} has no reader named {browser!r}; "
            f"available: {', '.join(sorted(browser_readers(module))) or 'none'}"
        ) from None
    try:
        jar = reader(domain=domain)
    except SessionUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - the reader's own errors get classified
        raise SessionUnavailable(
            f"could not read {browser} cookies for {domain}: {type(exc).__name__}"
        ) from exc
    out: list[Cookie] = []
    for item in jar:
        out.append(
            Cookie(
                name=str(getattr(item, "name", "") or ""),
                value=str(getattr(item, "value", "") or ""),
                domain=host_of(str(getattr(item, "domain", "") or "")),
                path=str(getattr(item, "path", "") or "/"),
                expires=_expiry_from(getattr(item, "expires", None)),
                secure=bool(getattr(item, "secure", False)),
                host_only=(not bool(getattr(item, "domain_specified", False))
                           if hasattr(item, "domain_specified")
                           else not str(getattr(item, "domain", "")).startswith(".")),
            )
        )
    kept = [cookie for cookie in out if cookie.name and cookie.domain]
    # M-49: reading a browser's profile DB is a sensitive act — the whole jar
    # for a domain, re-read on every TTL expiry and heartbeat. It now leaves a
    # trace naming browser, domain and count, and nothing else.
    _LOGGER.info(
        "cookie-profile-read browser=%s domain=%s cookies=%d",
        browser, domain, len(kept),
    )
    return kept


def browser_readers(module=None) -> tuple[str, ...]:
    """Browser names the installed reader exposes (empty when it is not installed)."""
    try:
        module = module or _reader_module()
    except SessionUnavailable:
        return ()
    names = [
        name
        for name in ("chrome", "chromium", "edge", "firefox", "safari", "brave", "opera", "vivaldi")
        if callable(getattr(module, name, None))
    ]
    return tuple(names)


Loader = Callable[[], "Sequence[Cookie | dict]"]


@dataclass
class _Entry:
    host: str
    source: str
    loader: Loader | None = None
    session: Session | None = None
    refresh_error: str | None = None


class SessionBank:
    """Per-site sessions: registered sources, TTL, health check, heartbeat."""

    def __init__(
        self,
        clock: Callable[[], float] = time.time,
        ttl: float = 3600.0,
        refresh_after: float = 0.75,
        health_check: Callable[[Session, float], bool] | None = None,
    ) -> None:
        self.clock = clock
        self.ttl = float(ttl)
        self.refresh_after = float(refresh_after)
        self.health_check = health_check or default_health
        self._entries: dict[str, _Entry] = {}

    def register(self, host: str, loader: Loader, source: str = "custom") -> None:
        """Register a re-readable source for one host; it replaces any session held."""
        key = host_of(host)
        if not key:
            raise ValueError("register needs a host or URL")
        self._entries[key] = _Entry(host=key, source=source, loader=loader)

    def register_file(self, host: str, path: str | Path) -> None:
        file_path = Path(path)
        self.register(host, lambda: parse_cookie_file(file_path), f"file:{file_path.name}")

    def register_browser(self, host: str, browser: str = "chrome") -> None:
        key = host_of(host)
        self.register(host, lambda: load_browser_cookies(browser, key), f"browser:{browser}")

    def put(self, host: str, cookies: Iterable[Cookie | dict], source: str = "manual") -> Session:
        """Install a session directly, for callers that already hold the cookies."""
        key = host_of(host)
        if not key:
            raise ValueError("put needs a host or URL")
        now = self.clock()
        session = _session_from(key, cookies, now, self.ttl, source)
        self._entries[key] = _Entry(host=key, source=source, session=session)
        return session

    def get(self, host_or_url: str) -> Session:
        """The session for this host, refreshed if it is aging. Raises when absent."""
        key = host_of(host_or_url)
        entry = self._entries.get(key)
        if entry is None:
            raise NoSessionRegistered(
                f"no session for {key or host_or_url!r}: register one with "
                "register_browser() or register_file()"
            )
        now = self.clock()
        session = entry.session
        if session is None or session.expired(now):
            session = self._load(entry, now)
        elif session.aging(now, self.refresh_after):
            refreshed = self._refresh(entry, now)
            if refreshed is not None:
                session = refreshed
        if not self.health_check(session, now):
            entry.session = None
            raise SessionUnhealthy(
                f"session for {key} from {entry.source} is not healthy: "
                "no live cookie covers the host"
            )
        entry.session = session
        return session

    def has(self, host_or_url: str) -> bool:
        """Whether a session or a source exists — never triggers a read."""
        entry = self._entries.get(host_of(host_or_url))
        return entry is not None and (entry.session is not None or entry.loader is not None)

    def hosts(self) -> list[str]:
        return sorted(self._entries)

    def invalidate(self, host_or_url: str) -> None:
        entry = self._entries.get(host_of(host_or_url))
        if entry is not None:
            entry.session = None

    def heartbeat(self, host_or_url: str | None = None) -> list[str]:
        """Refresh every aging session now; returns the hosts actually re-read."""
        now = self.clock()
        refreshed: list[str] = []
        for key in self.hosts():
            if host_or_url is not None and key != host_of(host_or_url):
                continue
            entry = self._entries[key]
            if entry.session is None or entry.loader is None:
                continue
            if entry.session.aging(now, self.refresh_after):
                if self._refresh(entry, now) is not None:
                    refreshed.append(key)
        return refreshed

    def health(self) -> list[dict]:
        """Per-host status for ``scraper doctor`` — counts and ages, never values."""
        now = self.clock()
        rows: list[dict] = []
        for key in self.hosts():
            entry = self._entries[key]
            session = entry.session
            status = "not-read"
            if session is not None:
                if session.expired(now):
                    status = "expired"
                elif not self.health_check(session, now):
                    status = "unhealthy"
                elif session.aging(now, self.refresh_after):
                    status = "aging"
                else:
                    status = "fresh"
            elif entry.loader is None:
                status = "empty"
            rows.append(
                {
                    "host": key,
                    "source": entry.source,
                    "status": status,
                    "cookie_count": len(session.cookies) if session else 0,
                    "age_seconds": round(session.age(now), 1) if session else None,
                    "ttl_seconds": session.ttl if session else self.ttl,
                    "refresh_error": entry.refresh_error,
                }
            )
        return rows

    def _load(self, entry: _Entry, now: float) -> Session:
        if entry.loader is None:
            raise NoSessionRegistered(
                f"no session for {entry.host}: nothing was ever read from {entry.source}"
            )
        try:
            cookies = list(entry.loader())
        except SessionUnavailable:
            raise
        except Exception as exc:  # noqa: BLE001 - a source's failure is classified, not raw
            raise SessionUnavailable(
                f"session source {entry.source} for {entry.host} failed: {type(exc).__name__}"
            ) from exc
        session = _session_from(entry.host, cookies, now, self.ttl, entry.source)
        entry.session = session
        entry.refresh_error = None
        return session

    def _refresh(self, entry: _Entry, now: float) -> Session | None:
        """Re-read the same source. Failure keeps the old session and records why."""
        if entry.loader is None:
            return None
        try:
            cookies = list(entry.loader())
        except Exception as exc:  # noqa: BLE001 - heartbeat must not break the request
            entry.refresh_error = type(exc).__name__
            return None
        try:
            entry.session = _session_from(entry.host, cookies, now, self.ttl, entry.source)
        except SessionUnavailable as exc:
            entry.refresh_error = type(exc).__name__
            entry.session = None
            return None
        entry.refresh_error = None
        return entry.session


def _session_from(
    host: str, cookies: Iterable[Cookie | dict], now: float, ttl: float, source: str
) -> Session:
    normalized = tuple(_coerce(item) for item in cookies)
    if not normalized:
        raise SessionUnavailable(f"session source {source} for {host} yielded no usable cookies")
    return Session(host=host, cookies=normalized, acquired_at=now, ttl=ttl, source=source)
