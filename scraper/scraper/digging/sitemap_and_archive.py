"""The cheap oracles: what a site publishes about itself, and what the archive kept.

Three lanes, one document each, all of them listing pages the site's own
navigation hides: ``/sitemap.xml`` (which may be an *index* of sitemaps, so it
is followed exactly one level — an index that names itself is a loop, and one
that names an index is not an invitation), an RSS or Atom feed, and the Wayback
CDX index.

Two rules hold across all three. Every URL an oracle names is allowlist-checked
before it is returned, because an oracle is a list of URLs somebody else wrote
and handing one back is how a manifest ends up requesting a host the operator
never listed. And the archive is a third party: ``web.archive.org`` is only
asked if the operator put it on the list, and if it is not there the lane
refuses rather than routing around the boundary.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from urllib.parse import urlencode, urljoin, urlsplit, urlunsplit

from ..core.budget import PAGE, Governor
from ..core.logbook import Logbook
from ..core.robots import Robots
from ..core.targets import guard, visible
from ..detectors.base import require
from ..session.rider import registrable_host
from ._fetch import Fetch, PageResponse, page_get

__all__ = [
    "CDX_ENDPOINT",
    "SITEMAP_PATH",
    "ORACLE_RSS",
    "ORACLE_SITEMAP",
    "ORACLE_WAYBACK",
    "OracleHit",
    "SitemapAndArchive",
]

ORACLE_SITEMAP = "sitemap"
ORACLE_RSS = "rss"
ORACLE_WAYBACK = "wayback"

SITEMAP_PATH = "/sitemap.xml"
FEED_PATHS = ("/rss", "/feed", "/rss.xml", "/atom.xml")
CDX_ENDPOINT = "https://web.archive.org/cdx/search/cdx"
# A sitemap index may be fetched one level down; below that the URLs are
# reported, not chased.
MAX_INDEX_DEPTH = 1

_LOC = re.compile(r"<loc>\s*(.*?)\s*</loc>", re.IGNORECASE | re.DOTALL)
_LASTMOD = re.compile(r"<lastmod>\s*(.*?)\s*</lastmod>", re.IGNORECASE | re.DOTALL)
_URL_BLOCK = re.compile(r"<url\b[^>]*>(.*?)</url>", re.IGNORECASE | re.DOTALL)
_SITEMAP_BLOCK = re.compile(r"<sitemap\b[^>]*>(.*?)</sitemap>", re.IGNORECASE | re.DOTALL)
_ITEM_BLOCK = re.compile(r"<(?:item|entry)\b[^>]*>(.*?)</(?:item|entry)>",
                         re.IGNORECASE | re.DOTALL)
# RSS puts the page in <link>text</link>, Atom in <link href="text"/>; both are
# the item's address and both are read.
_LINK_TEXT = re.compile(r"<link\b[^>]*>\s*(.*?)\s*</link>", re.IGNORECASE | re.DOTALL)
_HREF = re.compile(r"""href=["']([^"'<>]*)["']""", re.IGNORECASE)
_INDEX_MARK = re.compile(r"<sitemapindex\b", re.IGNORECASE)


@dataclass(frozen=True)
class OracleHit:
    """One page an oracle named, with whatever date it attached."""

    url: str
    oracle: str
    last_modified: str | None = None
    depth: int = 0


def _clean(value: str) -> str:
    """Strip an XML CDATA wrapper and surrounding space."""
    text = (value or "").strip()
    if text.startswith("<![CDATA[") and text.endswith("]]>"):
        text = text[9:-3].strip()
    return text


class SitemapAndArchive:
    """Read the indexes a site publishes, and the archive's copy of them."""

    def __init__(
        self,
        targets: dict | None = None,
        governor: Governor | None = None,
        fetch: Fetch = page_get,
        logbook: Logbook | None = None,
        max_documents: int = 8,
        max_hits: int = 500,
        cdx_endpoint: str = CDX_ENDPOINT,
    ) -> None:
        self.targets = targets
        self.governor = governor
        self.fetch = fetch
        self.logbook = logbook
        self.max_documents = max(1, int(max_documents))
        self.max_hits = max(1, int(max_hits))
        self.cdx_endpoint = cdx_endpoint
        self._documents = 0

    def sitemap(self, url: str) -> list[OracleHit]:
        """One sitemap document, or one index plus the sitemaps it names."""
        require(url, "sitemap", self.targets, self.logbook)
        return self._sitemap(url, depth=0)

    def discover(self, site_url: str, robots: Robots | None = None) -> list[OracleHit]:
        """The sitemaps this site points at: robots' ``Sitemap:`` lines and ``/sitemap.xml``.

        The origin's own ``/sitemap.xml`` is tried even when robots.txt is
        unreadable — a site with no robots file still publishes an index, and an
        unreadable rules file is a reason to be quiet, not a reason to stop
        reading what the site hands over.
        """
        require(site_url, "sitemap", self.targets, self.logbook)
        origin = _origin(site_url) + "/"
        robots = robots or Robots(governor=self.governor, targets=self.targets)
        candidates = [urljoin(origin, declared) for declared in robots.sitemaps(site_url)]
        candidates.append(urljoin(origin, SITEMAP_PATH))
        hits: list[OracleHit] = []
        for candidate in _unique(candidates):
            if self._documents >= self.max_documents:
                self._event("sitemap-halt", candidate, "max-documents")
                break
            if not visible(candidate, self.targets):
                self._event("oracle-skipped", candidate, "not-in-allowlist")
                continue
            hits.extend(self._sitemap(candidate, depth=0))
        return hits[: self.max_hits]

    def feed(self, url: str) -> list[OracleHit]:
        """One RSS or Atom feed. Gated on the same grant as a sitemap.

        Both are the site's own published index of its pages, so one grant covers
        both; the ``oracle`` field still says which one a page came from.
        """
        require(url, "sitemap", self.targets, self.logbook)
        body = self._read(url)
        if body is None:
            return []
        hits: list[OracleHit] = []
        for block in _ITEM_BLOCK.finditer(body):
            inner = block.group(1)
            locs = _LOC.findall(inner) or _LINK_TEXT.findall(inner) or _HREF.findall(inner)
            stamp = _first(_LASTMOD.findall(inner))
            for raw in locs:
                hits.append(self._hit(raw, url, ORACLE_RSS, stamp, depth=0))
        return [hit for hit in hits if hit is not None][: self.max_hits]

    def wayback(self, site_url: str) -> list[OracleHit]:
        """What the archive holds for this host, pruned to the host and the list."""
        require(site_url, "archive", self.targets, self.logbook)
        query = urlencode(
            {
                "url": site_url,
                "matchType": "domain",
                "output": "json",
                "fl": "timestamp,original",
                "collapse": "urlkey",
                "limit": self.max_hits,
            }
        )
        endpoint = f"{self.cdx_endpoint}?{query}"
        guard(endpoint, self.targets)
        body = self._read(endpoint)
        if body is None:
            return []
        origin_host = registrable_host(site_url)
        hits: list[OracleHit] = []
        for row in _cdx_rows(body):
            if len(row) < 2:
                continue
            stamp, original = str(row[0]), str(row[1])
            if registrable_host(original) != origin_host:
                # A domain query answers with more than this site's own family.
                self._event("oracle-skipped", original, "foreign-host")
                continue
            hits.append(self._hit(original, site_url, ORACLE_WAYBACK, stamp, depth=0))
        return [hit for hit in hits if hit is not None][: self.max_hits]

    def _sitemap(self, url: str, depth: int) -> list[OracleHit]:
        body = self._read(url)
        if body is None:
            return []
        if _INDEX_MARK.search(body):
            return self._index(url, body, depth)
        hits: list[OracleHit] = []
        for block in _URL_BLOCK.finditer(body):
            raw = _first(_LOC.findall(block.group(1)))
            stamp = _first(_LASTMOD.findall(block.group(1)))
            hits.append(self._hit(raw, url, ORACLE_SITEMAP, stamp, depth=depth))
        if not hits:
            # A flat sitemap with no <url> blocks: read the <loc> list directly.
            for raw in _LOC.findall(body):
                hits.append(self._hit(raw, url, ORACLE_SITEMAP, None, depth=depth))
        return [hit for hit in hits if hit is not None]

    def _index(self, url: str, body: str, depth: int) -> list[OracleHit]:
        hits: list[OracleHit] = []
        for block in _SITEMAP_BLOCK.finditer(body):
            raw = _first(_LOC.findall(block.group(1)))
            stamp = _first(_LASTMOD.findall(block.group(1)))
            child = self._hit(raw, url, ORACLE_SITEMAP, stamp, depth=depth + 1)
            if child is None:
                continue
            if depth >= MAX_INDEX_DEPTH or self._documents >= self.max_documents:
                # Named, not chased: the caller sees there is more underneath.
                self._event("sitemap-depth-cap", child.url, "index-depth")
                hits.append(child)
                continue
            hits.extend(self._sitemap(child.url, depth=depth + 1))
        return hits

    def _hit(self, raw: str, base_url: str, oracle: str,
             last_modified: str | None, depth: int) -> OracleHit | None:
        """Absolutize one named URL and refuse it if the operator did not list it."""
        absolute = urljoin(base_url, _clean(raw))
        if urlsplit(absolute).scheme not in ("http", "https"):
            return None
        if not visible(absolute, self.targets):
            self._event("oracle-skipped", absolute, "not-in-allowlist")
            return None
        return OracleHit(url=absolute, oracle=oracle, last_modified=last_modified, depth=depth)

    def _read(self, url: str) -> str | None:
        """One oracle document, metered before it is sent."""
        if self.governor is not None:
            self.governor.acquire((urlsplit(url).hostname or "").lower(), PAGE)
        self._documents += 1
        response: PageResponse = self.fetch(url)
        if response.status != 200:
            return None
        return response.body.decode("utf-8", "replace")

    def _event(self, kind: str, url: str, reason: str) -> None:
        if self.logbook is not None:
            self.logbook.event(kind, url=url, reason=reason)


def _cdx_rows(body: str) -> list[list[object]]:
    """The rows of a CDX JSON response, header row dropped; [] when unparsable."""
    try:
        parsed = json.loads(body)
    except ValueError:
        return []
    if not isinstance(parsed, list) or not parsed:
        return []
    first = parsed[0]
    rows = parsed[1:] if isinstance(first, list) and first and first[0] == "timestamp" else parsed
    return [row for row in rows if isinstance(row, list)]


def _origin(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc, "", "", ""))


def _unique(values: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        if value and value not in seen:
            seen.add(value)
            out.append(value)
    return out


def _first(values: list[str]) -> str | None:
    return _clean(values[0]) if values else None
