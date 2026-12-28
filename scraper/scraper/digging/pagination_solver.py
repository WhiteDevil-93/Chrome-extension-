"""Pagination grammar: read the gallery's counting system, then count with it.

Sites paginate in dialects: ``?page=2``, ``?p=2``, ``?offset=20`` (step 20!),
``/page/2``, ``/index2.html``. Given the links one page already confesses,
:func:`infer_grammar` names the dialect and its step; the solver then walks
successors under the governor and **halts on repetition** — when a page yields
nothing new we have not already read, the well is dry and the walk stops,
rather than fetching ``?page=2718`` until the CDN starts charging.

Where the site states its own successor (``<a rel="next">``) the solver takes
that statement instead of inferring a counter, because a site's declared next
is better evidence than a guessed dialect — and when that next leaves the
allowlist the walk stops there rather than leaving scope or raising.

Two failure modes this design refuses: blindly incrementing a parameter that
was never a page number (grammar inference trusts only *observed exemplars*, and
refuses a lone one), and treating "server returned 200" as "new content"
(200-with-identical-body is the generator gallery, and it gets the same halt as
a 404).
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from urllib.parse import parse_qs, urldefrag, urlencode, urljoin, urlsplit, urlunsplit

from ..core.budget import PAGE, Governor
from ..core.logbook import Logbook
from ..core.targets import guard, visible
from ..detectors.base import require
from ._fetch import Fetch, PageResponse, page_get
from .link_graph import extract_links

__all__ = [
    "TECHNIQUE",
    "Grammar",
    "PaginationSolver",
    "infer_grammar",
    "next_link",
]

TECHNIQUE = "pagination"

# Query parameters that only count when two exemplars prove they step.
_PAGE_PARAMS = ("page", "p", "pageno", "pn")
_OFFSET_PARAMS = ("offset", "start", "from")
_PATH_PAGE = re.compile(
    r"""^(?P<head>.*/(?:page|index)[/-]?)(?P<num>\d+)(?P<tail>\.html?|/)?/?$""",
    re.IGNORECASE,
)
_LINKED_TAG = re.compile(r"""<(?:a|link)\b[^>]*>""", re.IGNORECASE)
_ATTRIBUTE = re.compile(r"""([A-Za-z][\w:-]*)\s*=\s*["']([^"'<>]*)["']""")


@dataclass(frozen=True)
class Grammar:
    """One inferred pagination dialect. ``step`` is measured, never assumed.

    ``first_value`` is the smallest exemplar value observed and ``step`` the gap
    between them, so page number ``n`` of the walk is the value a site that
    started its count at ``first_value`` would print for it — a site that counts
    ``offset`` from 0 in twenties and a site that counts ``page`` from 1 in ones
    are both walked by the same arithmetic.
    """

    style: str  # "page" | "offset" | "path"
    name: str | None = None
    step: int = 1
    first_value: int = 1

    def value_at(self, n: int) -> int:
        return self.first_value + (max(1, int(n)) - 1) * self.step

    def value_in(self, url: str) -> int | None:
        """The value this dialect's counter holds in ``url``, or None if absent."""
        parts = urlsplit(url)
        if self.style == "path":
            match = _PATH_PAGE.match(parts.path)
            return int(match.group("num")) if match else None
        values = parse_qs(parts.query, keep_blank_values=True).get(self.name or "", [])
        return int(values[0]) if values and values[0].isdigit() else None

    def after(self, url: str) -> str:
        """One step past ``url``.

        Anchored on the URL actually in hand rather than on a page number, so a
        caller holding a feed whose own address carries no counter still gets the
        first page it named, not the second: ``first_value`` is where the
        dialect's count starts, and a page with no counter in it is the page
        before that.
        """
        current = self.value_in(url)
        value = self.first_value if current is None else current + self.step
        return self._rewrite(url, value)

    def successor(self, url: str, n: int) -> str:
        return self._rewrite(url, self.value_at(n))

    def _rewrite(self, url: str, value: int) -> str:
        parts = urlsplit(url)
        if self.style == "path":
            match = _PATH_PAGE.match(parts.path)
            if match is None:
                return url
            head, tail = match.group("head"), match.group("tail") or ""
            return urlunsplit(parts._replace(path=f"{head}{value}{tail}"))
        query = parse_qs(parts.query, keep_blank_values=True)
        query[self.name or ""] = [str(value)]
        return urlunsplit(parts._replace(query=urlencode(query, doseq=True)))


def _param_values(urls: Iterable[str], name: str) -> list[int]:
    """Every integer value ``name`` takes across ``urls``, deduped, ascending."""
    found: set[int] = set()
    for url in urls:
        for raw in parse_qs(urlsplit(url).query, keep_blank_values=True).get(name, []):
            if raw.isdigit():
                found.add(int(raw))
    return sorted(found)


def _constant_step(values: list[int]) -> int | None:
    """The single positive gap between consecutive values, or None."""
    if len(values) < 2:
        return None
    deltas = {b - a for a, b in zip(values, values[1:], strict=False)}
    if len(deltas) != 1:
        return None
    (step,) = deltas
    return step if step > 0 else None


def infer_grammar(urls: Iterable[str]) -> Grammar | None:
    """Name the dialect from >=2 exemplars of it; one exemplar is a coincidence."""
    urls = list(urls)
    best: Grammar | None = None
    best_support = 0

    for name in _PAGE_PARAMS:
        values = _param_values(urls, name)
        if _constant_step(values) is not None:
            support = len(values)
            if support > best_support:
                best, best_support = Grammar("page", name, 1, values[0]), support

    for name in _OFFSET_PARAMS:
        values = _param_values(urls, name)
        step = _constant_step(values)
        if step is not None:
            support = len(values)
            if support > best_support:
                best, best_support = Grammar("offset", name, step, values[0]), support

    by_head: dict[tuple[str, str], list[int]] = {}
    for url in urls:
        match = _PATH_PAGE.match(urlsplit(url).path)
        if match:
            key = (match.group("head"), match.group("tail") or "")
            by_head.setdefault(key, []).append(int(match.group("num")))
    for (head, tail), nums in by_head.items():
        nums = sorted(set(nums))
        if _constant_step(nums) is not None:
            support = len(nums)
            if support > best_support:
                best, best_support = Grammar("path", f"{head}*{tail}", 1, nums[0]), support

    return best


def next_link(html: str, base_url: str) -> str | None:
    """The page's own declared successor (``rel="next"``), or None."""
    for tag in _LINKED_TAG.finditer(html):
        attrs = {key.lower(): value for key, value in _ATTRIBUTE.findall(tag.group(0))}
        if "next" not in (attrs.get("rel") or "").lower().split():
            continue
        absolute, _ = urldefrag(urljoin(base_url, attrs.get("href") or ""))
        if absolute.startswith(("http://", "https://")):
            return absolute
    return None


class PaginationSolver:
    """Walk the inferred pages until repetition says stop."""

    def __init__(
        self,
        targets: dict | None = None,
        governor: Governor | None = None,
        fetch: Fetch = page_get,
        logbook: Logbook | None = None,
        max_pages: int = 12,
    ) -> None:
        self.targets = targets
        self.governor = governor
        self.fetch = fetch
        self.logbook = logbook
        self.max_pages = max(1, int(max_pages))

    def crawl(self, seed_url: str, seed_html: str | None = None, *,
              on_page: Callable[[str, str], None] | None = None) -> list[tuple[str, str]]:
        """(url, html) for every page until the first repeat; page 1 is the seed.

        `on_page` runs immediately after each successful fetch, before repeat
        filtering and before the next request, so a caller can persist resume
        state even when a later page interrupts the walk.

        The seed's own URL counts as an exemplar: a gallery that prints
        ``?page=2`` and ``?page=3`` while sitting on ``?page=1`` is describing a
        counter whose first page is the one we are holding, and dropping the
        seed from the evidence would make the walk start a page too late.
        """
        require(seed_url, TECHNIQUE, self.targets, self.logbook)
        seed_page = seed_html if seed_html is not None else self._page(seed_url)
        if seed_page is None:
            self._event("pagination-halt", seed_url, "dead-end")
            return []
        if on_page is not None:
            on_page(seed_url, seed_page)
        pages: list[tuple[str, str]] = [(seed_url, seed_page)]
        grammar = infer_grammar(extract_links(seed_page, seed_url) + [seed_url])
        seen_bodies = {seed_page}
        seen_urls = {seed_url}
        current_url, current_html = seed_url, seed_page

        for n in range(2, self.max_pages + 1):
            if grammar is not None:
                next_url = grammar.successor(seed_url, n)
            else:
                next_url = next_link(current_html, current_url)
            if not next_url or next_url in seen_urls:
                self._event("pagination-halt", next_url or current_url, "repetition")
                break
            if not visible(next_url, self.targets):
                # The chain left the operator's list: stop, and send nothing there.
                self._event("pagination-halt", next_url, "off-allowlist")
                break
            guard(next_url, self.targets)
            body = self._page(next_url)
            if body is None:
                self._event("pagination-halt", next_url, "dead-end")
                break
            if on_page is not None:
                on_page(next_url, body)
            if body in seen_bodies:
                # 200 with a body we already read is the generator gallery.
                self._event("pagination-halt", next_url, "repetition")
                break
            seen_bodies.add(body)
            seen_urls.add(next_url)
            pages.append((next_url, body))
            current_url, current_html = next_url, body
        else:
            self._event("pagination-halt", seed_url, "max-pages")

        if grammar is None and next_link(seed_page, seed_url) is None:
            self._event("pagination-unknown", seed_url, "no-two-exemplars")
        return pages

    def _page(self, url: str) -> str | None:
        """One page, metered: a refused grant means the request is never made."""
        if self.governor is not None:
            self.governor.acquire((urlsplit(url).hostname or "").lower(), PAGE)
        response: PageResponse = self.fetch(url)
        if response.status != 200:
            return None
        return response.body.decode("utf-8", "replace")

    def _event(self, kind: str, url: str, reason: str) -> None:
        if self.logbook is not None:
            self.logbook.event(kind, url=url, reason=reason)
