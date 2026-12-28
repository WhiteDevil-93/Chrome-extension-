"""robots.txt: fetch, cache, honour.

Conservative in a specific way: an absent robots.txt (404) means the site made
no statement, so the path is permitted with ``robots-absent`` on the record; an
unreadable one (403/5xx/transport failure) means the site may have made one we
could not read, so everything under it is refused as ``robots-unreadable``. A
fetch that has to guess therefore fails closed, never open.

The fetch of robots.txt itself is a request: it passes the allowlist and takes
a page grant from the governor.
"""

from __future__ import annotations

import re
import time
import urllib.error
from collections.abc import Callable
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

from ..toolkit import TransportError, confined_request
from .budget import PAGE, Governor
from .targets import guard, redirect_allower

DEFAULT_TTL = 1800.0
DEFAULT_UA = "AblieratedScraper/0.1 (+authorized personal use)"
# A robots.txt is a statement of rules, not a payload: read enough of one and no
# further, whatever the host decides to send back.
ROBOTS_READ_LIMIT = 200_000

# Decision reason codes, so a log line always names why.
ALLOW = "robots-allow"
ABSENT = "robots-absent"
NO_RULE = "robots-no-rule"
DISALLOW = "robots-disallow"
UNREADABLE = "robots-unreadable"


class RobotsUnreadable(RuntimeError):
    """The site's rules could not be read, so nothing under it is assumed free."""


@dataclass(frozen=True)
class Rule:
    allow: bool
    path: str

    def matches(self, path: str) -> bool:
        pattern = re.escape(self.path)
        # robots syntax: * is any run of characters, a trailing $ anchors.
        anchored = pattern.endswith(r"\$")
        if anchored:
            pattern = pattern[:-2]
        pattern = pattern.replace(r"\*", ".*")
        regex = pattern + ("$" if anchored else "")
        return re.match(regex, path) is not None


@dataclass
class _Group:
    agents: list[str]
    rules: list[Rule] = field(default_factory=list)
    crawl_delay: float | None = None


@dataclass
class Robots:
    """Per-host rules with a TTL cache."""

    governor: Governor | None = None
    targets: dict | None = None
    ttl: float = DEFAULT_TTL
    user_agent: str = DEFAULT_UA
    fetch: Callable[[str, str], tuple[int, str]] | None = None
    clock: Callable[[], float] = time.time
    _cache: dict[str, tuple[float, list[_Group], list[str]]] = field(default_factory=dict)

    def can_fetch(self, url: str) -> bool:
        return self.decide(url).allowed

    @dataclass(frozen=True)
    class Decision:
        allowed: bool
        reason: str

    def decide(self, url: str) -> Robots.Decision:
        try:
            groups, _ = self._rules_for(url)
        except RobotsUnreadable as error:
            return self.Decision(False, f"{UNREADABLE}:{error}")
        parsed = urlsplit(url)
        path = parsed.path or "/"
        group = _select(groups, self.user_agent)
        if group is None:
            return self.Decision(True, ABSENT)
        best: Rule | None = None
        for rule in group.rules:
            if rule.matches(path) and (best is None or len(rule.path) > len(best.path)):
                best = rule
        if best is None:
            return self.Decision(True, NO_RULE)
        return self.Decision(best.allow, ALLOW if best.allow else DISALLOW)

    def crawl_delay(self, url: str) -> float | None:
        try:
            groups, _ = self._rules_for(url)
        except RobotsUnreadable:
            return None
        group = _select(groups, self.user_agent)
        if group is None:
            return None
        return group.crawl_delay

    def sitemaps(self, url: str) -> list[str]:
        try:
            _, sitemaps = self._rules_for(url)
        except RobotsUnreadable:
            return []
        return list(sitemaps)

    def invalidate(self, host: str | None = None) -> None:
        if host is None:
            self._cache.clear()
            return
        needle = host.lower()
        for origin in list(self._cache):
            parsed = urlsplit(origin)
            if (origin.lower() == needle or parsed.netloc.lower() == needle
                    or (parsed.hostname or "").lower() == needle):
                self._cache.pop(origin, None)

    def _rules_for(self, url: str) -> tuple[list[_Group], list[str]]:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        if not host:
            raise RobotsUnreadable("host-less url")
        # Robots rules belong to an origin, not a hostname: two ports can
        # publish different policies on the same loopback host.
        origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
        now = self.clock()
        cached = self._cache.get(origin)
        if cached and cached[0] > now:
            return cached[1], cached[2]
        robots_url = f"{parsed.scheme}://{parsed.netloc}/robots.txt"
        status, body = self._get(robots_url)
        groups, sitemaps = parse_robots(body) if status == 200 else ([], [])
        self._cache[origin] = (now + self.ttl, groups, sitemaps)
        return groups, sitemaps

    def _get(self, url: str) -> tuple[int, str]:
        guard(url, self.targets)
        if self.governor is not None:
            host = (urlsplit(url).hostname or "").lower()
            self.governor.acquire(host, PAGE)
        try:
            if self.fetch is None:
                status, body = _http_get(url, self.user_agent, self.targets)
            else:
                status, body = self.fetch(url, self.user_agent)
        except urllib.error.HTTPError as error:
            status, body = int(error.code), ""
        except (TransportError, urllib.error.URLError, OSError, TimeoutError) as error:
            raise RobotsUnreadable("transport-failure") from error
        # One ladder for both paths: an injected fetch may raise HTTPError or
        # return its status, and widepipe's transport always returns the status,
        # so anything that is not 200 or 404 is unreadable rather than absent.
        if status == 404:
            return 404, ""
        if status != 200:
            raise RobotsUnreadable(f"http-{status}")
        return status, body


def parse_robots(text: str) -> tuple[list[_Group], list[str]]:
    """Parse robots.txt into user-agent groups plus sitemap declarations."""
    groups: list[_Group] = []
    sitemaps: list[str] = []
    current: _Group | None = None
    for raw in str(text or "").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        field, _, value = line.partition(":")
        key = field.strip().lower()
        value = value.strip()
        if key == "user-agent":
            # Consecutive user-agent lines share the rules that follow them.
            if current is None or current.rules:
                current = _Group(agents=[value.lower()])
                groups.append(current)
            else:
                current.agents.append(value.lower())
        elif current is not None and key in ("allow", "disallow") and value:
            current.rules.append(Rule(allow=key == "allow", path=value))
        elif current is not None and key == "crawl-delay" and value:
            try:
                current.crawl_delay = float(value)
            except ValueError:
                pass
        elif key == "sitemap" and value:
            sitemaps.append(value)
    return groups, sitemaps


def _select(groups: list[_Group], ua: str = "") -> _Group | None:
    """Most specific user-agent group wins; ``*`` is the fallback."""
    ua = (ua or DEFAULT_UA).lower()
    best: _Group | None = None
    best_len = -1
    wildcard: _Group | None = None
    for group in groups:
        for agent in group.agents:
            if agent == "*":
                wildcard = wildcard or group
            elif ua.startswith(agent) and len(agent) > best_len:
                best, best_len = group, len(agent)
    return best or wildcard


def _http_get(url: str, ua: str, targets: dict | None = None) -> tuple[int, str]:
    """widepipe's transport, so a redirect cannot take the robots fetch off-scope.

    The allowlist that gated the first request gates every ``Location:`` hop
    too; a hop outside it raises RedirectRefused, which is a classified denial
    and deliberately not swallowed as a transport failure.
    """
    status, _headers, body = confined_request(
        "GET",
        url,
        headers={"User-Agent": ua, "Accept": "text/plain"},
        timeout=15.0,
        is_allowed=redirect_allower(targets),
        read_limit=ROBOTS_READ_LIMIT,
    )
    return int(status), body.decode("utf-8", "replace")


def absolutize(base: str, href: str) -> str:
    return urljoin(base, href)
