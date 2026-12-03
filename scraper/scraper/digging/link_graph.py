"""The link graph: expand related/detail pages, pruned to the host, depth-capped.

A gallery links its clips; each clip links two more galleries. Expanding that
without edges is how an afternoon turns into a terabyte, so every expansion is
same-registrable-domain (a site's "related" carousel that points at YouTube is
not this site's evidence), depth-capped, visited-once, and allowlist-gated
*per link* — same registrable domain is not the same thing as listed, and a
gallery that links ``cdn.itsname.test`` while only ``itsname.test`` is on the
list must not get that subdomain requested.

The frontier is plain data, and with a :class:`~scraper.core.state.State` handed
in it is also a durable one: what was discovered is queued, what was read is
settled, so a second crawl over the same file asks the host for nothing it
already answered for.
"""

from __future__ import annotations

import re
from collections import deque
from dataclasses import dataclass
from urllib.parse import urldefrag

from ..core.logbook import Logbook
from ..core.state import State
from ..core.targets import visible
from ..detectors.base import absolutize, require
from ..session.rider import registrable_host
from ._fetch import Fetch, page_get

__all__ = ["TECHNIQUE", "Edge", "LinkGraph", "extract_links"]

TECHNIQUE = "link_graph"

_HREF = re.compile(r"""<a\b[^>]*\bhref=["']([^"'\s]+)["']""", re.IGNORECASE)


@dataclass(frozen=True)
class Edge:
    """One discovered page and how many clicks from the seed it sits."""

    url: str
    depth: int


class LinkGraph:
    """Breadth-first expansion of a host's own links, capped and pruned."""

    def __init__(
        self,
        targets: dict | None = None,
        fetch: Fetch = page_get,
        logbook: Logbook | None = None,
        max_depth: int = 2,
        max_pages: int = 40,
    ) -> None:
        self.targets = targets
        self.fetch = fetch
        self.logbook = logbook
        self.max_depth = max(0, int(max_depth))
        self.max_pages = max(0, int(max_pages))

    def frontier(self, seed_url: str, seed_html: str | None = None,
                 state: State | None = None) -> list[Edge]:
        """All reachable same-host links within the cap — the crawl's to-visit list.

        ``seed_html`` is the document the caller is already looking at; without
        it the seed is fetched like any other page. With ``state`` the walk
        resumes: a page already settled there is not read again, and every
        discovered page is left queued for whoever crawls next.
        """
        require(seed_url, TECHNIQUE, self.targets, self.logbook)
        origin_host = registrable_host(seed_url)
        seen: set[str] = {seed_url}
        queue: deque[Edge] = deque([Edge(seed_url, 0)])
        out: list[Edge] = []
        while queue and len(out) < self.max_pages:
            edge = queue.popleft()
            # A body the caller is already holding spent no budget, so "do not
            # read it again" does not apply to it — otherwise a resumed seed,
            # which the caller read a moment ago, would strand its own links.
            held = seed_html is not None and edge.url == seed_url
            if not held and state is not None and state.is_visited(edge.url):
                if self.logbook is not None:
                    self.logbook.event("link-resumed", url=edge.url, reason="already-settled")
                continue
            if edge.depth >= self.max_depth:
                continue
            body = seed_html if held else self._fetch_body(edge.url, state)
            if body is None:
                continue
            for href in extract_links(body, edge.url):
                if len(out) >= self.max_pages:
                    # The cap bounds what is discovered, not merely what is read:
                    # a page with 500 links must not grow the queue past the cap.
                    break
                if href in seen:
                    continue
                seen.add(href)
                if registrable_host(href) != origin_host:
                    if self.logbook is not None:
                        self.logbook.event("link-pruned", url=href, reason="cross-domain")
                    continue
                if not visible(href, self.targets):
                    # Listed beats related: an unlisted same-domain host is skipped
                    # quietly, because the allowlist is the boundary, not a warning.
                    if self.logbook is not None:
                        self.logbook.event("link-skipped", url=href, reason="not-in-allowlist")
                    continue
                child = Edge(href, edge.depth + 1)
                out.append(child)
                queue.append(child)
                if state is not None:
                    state.push(child.url, depth=child.depth, parent=edge.url)
        return out

    def _fetch_body(self, url: str, state: State | None) -> str | None:
        response = self.fetch(url)
        if response.status != 200:
            return None
        if state is not None:
            state.mark_visited(url, TECHNIQUE)
        return response.body.decode("utf-8", "replace")


def extract_links(html: str, base_url: str) -> list[str]:
    """Every href in document order, absolutized, fragments dropped.

    A bare ``#anchor`` resolves to the page we are already holding, and the
    non-fetchable schemes (``blob:``, ``data:``, ``mailto:``) are the page's own
    bookkeeping — both are refused by the same seam the find lanes use, so the
    dig cannot invent a self-edge or a request for a data URI.
    """
    out: list[str] = []
    for match in _HREF.finditer(html):
        absolute = absolutize(base_url, match.group(1))
        if absolute is None:
            continue
        absolute, _ = urldefrag(absolute)
        if absolute.startswith(("http://", "https://")) and absolute not in out:
            out.append(absolute)
    return out
