"""The run loop: a seed URL in, a widepipe manifest out.

Every other module in this package is a lane — a way of finding, digging, or
refusing. A lane is not a program: until now the writers in
:mod:`scraper.output` were reachable only from tests, because nothing decided
which lanes to run, in what order, under how much budget, or when to stop. This
module is that decision, and it is deliberately small: the gates are the same
ones the lanes already obey, applied once at the one door every page leaves
through.

The door (:meth:`DiscoveryRun._door`) is the whole policy in force — allowlist,
robots, budget, the run's own page cap — so a lane cannot fetch a page the run
did not permit, and a refused page costs zero requests rather than a wasted one.
Lanes are handed :meth:`_door` as their ``fetch``, so metering is not something
each of them has to remember.

Two refusals are chosen over a smaller success. A page an oracle or a link
names that robots forbids is **not read** and the fixture's own hit counter
proves nothing was sent. A media URL outside the allowlist is **dropped**, with
the reason logged, rather than ending the run: one off-list CDN on a gallery
page is the site's mess, not a reason to lose the forty items that were in
scope. The emit-time guard in :mod:`scraper.output` stays as the second rail.

Enumeration (``enumeration/``) is not in this loop on purpose. Sweeping an
address space is a decision an operator makes about a site, not something a
crawl does to it on the way past.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from .core import budget as budget_mod
from .core.budget import BudgetExhausted, Governor
from .core.logbook import Logbook
from .core.robots import Robots
from .core.state import State
from .core.targets import visible
from .detectors import DomDig, Finding, ManifestHunter, PlayerConfig, StateSpelunker
from .detectors.base import TechniqueRefused
from .digging import LinkGraph, PaginationSolver, SitemapAndArchive
from .digging._fetch import MAX_PAGE_BYTES, Fetch, PageResponse, page_fetch
from .output import AcquisitionItem, Handoff, ManifestWriter
from .session.rider import SessionRider

__all__ = [
    "HALT_REASONS",
    "RUN_LEDGER_PREFIX",
    "DiscoveryRun",
    "RunReport",
    "RunResult",
]

# A closed set, so a halt in a log is always one of these sentences.
HALT_REASONS = ("finished", "page-cap", "budget-exhausted", "seed-unreadable")
RUN_LEDGER_PREFIX = "run:"

Lane = Callable[[str, str], Iterable[Finding]]


@dataclass(frozen=True)
class RunReport:
    """What one discovery run did, and the one reason it stopped."""

    seed: str
    pages_read: int = 0
    pages_refused: int = 0
    findings: int = 0
    items: int = 0
    by_technique: dict[str, int] = field(default_factory=dict)
    halt: str = "finished"
    detail: str | None = None

    def ledger(self) -> dict[str, object]:
        """The record a resumed run reads back out of the state file."""
        return {
            "seed": self.seed,
            "pages_read": self.pages_read,
            "pages_refused": self.pages_refused,
            "items": self.items,
            "halt": self.halt,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class RunResult:
    """The items a run accepted, with its report."""

    items: tuple[AcquisitionItem, ...] = ()
    report: RunReport = RunReport(seed="")

    def __len__(self) -> int:
        return len(self.items)


class DiscoveryRun:
    """Walk one seed to the end of its budget and describe what it evidenced."""

    def __init__(
        self,
        targets: dict | None = None,
        *,
        fetch: Fetch | None = None,
        governor: Governor | None = None,
        robots: Robots | None = None,
        state: State | None = None,
        rider: SessionRider | None = None,
        logbook: Logbook | None = None,
        max_pages: int = 25,
        max_depth: int = 2,
        max_links: int = 25,
        max_pagination: int = 12,
        max_oracle_pages: int = 10,
        use_oracles: bool = True,
    ) -> None:
        self.targets = targets
        self.governor = governor or Governor()
        self.state = state
        self.rider = rider
        self.logbook = logbook or Logbook()
        self.fetch = fetch or page_fetch(targets)
        # The rules file is metered by the same governor — it is a request like
        # any other — but not gated by robots, because reading the rules is what
        # lets the gate say anything at all. It rides *this* run's transport so
        # the confinement, and any session or fixture the operator supplied,
        # covers the rules too: a second transport would silently bypass both.
        self.robots = (
            robots
            if robots is not None
            else Robots(targets=targets, governor=self.governor, fetch=self._rules_fetch)
        )
        self.max_pages = max(0, int(max_pages))
        self.max_depth = max(0, int(max_depth))
        self.max_links = max(0, int(max_links))
        self.max_pagination = max(0, int(max_pagination))
        self.max_oracle_pages = max(0, int(max_oracle_pages))
        self.use_oracles = bool(use_oracles)
        self.writer = ManifestWriter(targets)
        self._lanes: tuple[tuple[str, Lane], ...] = self._build_lanes()
        self._granted = 0
        self._read = 0
        self._refused = 0
        self._findings = 0
        self._halt: str | None = None
        self._detail: str | None = None

    # -- the public surface ------------------------------------------------

    def discover(self, seed_url: str, seed_html: str | None = None) -> RunResult:
        """FIND on every page this seed reaches; the accepted items, and the report.

        ``seed_html`` is the document the caller is already holding: passing it
        means the seed costs no request, and the dig out from it proceeds
        regardless.
        """
        self._reset()
        items: dict[str, AcquisitionItem] = {}
        counts: dict[str, int] = {}

        seed_page = seed_html if seed_html is not None else self._read_page(seed_url)
        if seed_page is None:
            if self._last_refusal == "already-settled":
                # Nothing left to do is a finished run, not a broken one.
                self._halt_run("finished", seed_url, "seed already settled")
            else:
                self._halt_run("seed-unreadable", seed_url, self._last_refusal)
        else:
            self._harvest(seed_url, seed_page, items, counts)
            self._dig(seed_url, seed_page, items, counts)

        accepted = tuple(items.values())
        report = RunReport(
            seed=seed_url,
            pages_read=self._read,
            pages_refused=self._refused,
            findings=self._findings,
            items=len(accepted),
            by_technique=dict(counts),
            halt=self._halt or "finished",
            detail=self._detail,
        )
        if self.state is not None:
            self.state.kv_set(f"{RUN_LEDGER_PREFIX}{_host(seed_url)}", report.ledger())
        return RunResult(items=accepted, report=report)

    def emit(
        self,
        directory: str | Path,
        name: str,
        items: Iterable[AcquisitionItem],
        *,
        fmt: str = "hls",
        live: bool = False,
    ) -> tuple[Path, Path]:
        """Write the pair the acquisition pipeline reads: ``.m3u8``/``.mpd`` + sidecar."""
        return self.writer.write(directory, name, items, fmt=fmt, live=live)

    def handoff(self, seed_url: str, seed_html: str | None = None, *, fmt: str = "hls") -> Handoff:
        """Discover and build the manifest in one call, without touching disk."""
        result = self.discover(seed_url, seed_html)
        return self.writer.build(result.items, fmt=fmt)

    # -- the one door every page leaves through ----------------------------

    def _rules_fetch(self, url: str, _user_agent: str) -> tuple[int, str]:
        """robots.txt through the run's transport, as ``(status, body)``.

        The user agent is the transport's own: the rules are read as the same
        agent that reads the pages, which is what a site's rules are written
        against.
        """
        response = self.fetch(url)
        return response.status, response.body.decode("utf-8", "replace")

    def _door(self, url: str) -> PageResponse:
        """Allowlist, robots, budget, cap — then the fetch. Refused means unsent.

        The bytes grant is taken up front at the transport's own read cap rather
        than from the body's length after the fact: a grant refused after the
        read has already spent the bytes it just refused to allow.
        """
        if not visible(url, self.targets):
            self._refuse(url, "not-in-allowlist")
            return PageResponse(status=0)
        if self.robots is not None:
            # Reading the rules costs a page grant, so an exhausted budget raises
            # here rather than at the fetch below — and a disallowed page is not a
            # reason to stop the run, only a reason not to read that page.
            try:
                decision = self.robots.decide(url)
            except BudgetExhausted as error:
                self._refuse(url, "budget-exhausted")
                self._halt_run("budget-exhausted", url, str(error))
                return PageResponse(status=0)
            if not decision.allowed:
                self._refuse(url, decision.reason)
                return PageResponse(status=0)
        if self._granted >= self.max_pages:
            self._refuse(url, "page-cap")
            self._halt_run("page-cap", url)
            return PageResponse(status=0)
        host = (urlsplit(url).hostname or "").lower()
        try:
            self.governor.acquire(host, budget_mod.PAGE)
            self.governor.acquire(host, budget_mod.BYTES, cost=MAX_PAGE_BYTES)
        except BudgetExhausted as error:
            self._refuse(url, "budget-exhausted")
            self._halt_run("budget-exhausted", url, str(error))
            return PageResponse(status=0)
        self._granted += 1
        response = self.fetch(url)
        if response.status == 200:
            self._read += 1
            # A lane that already pulled a page through the door leaves the body
            # here, so the harvest reads it from the cache instead of spending a
            # second grant on the same document.
            self._bodies[url] = response.body
        return response

    def _read_page(self, url: str) -> str | None:
        """One page through the door, as text, or None with its reason recorded.

        A page read once is not read twice inside the run — the body cache for
        this run, the state file for the next one — so an oracle and a link graph
        that both name the same page spend one grant, not two.
        """
        cached = self._bodies.get(url)
        if cached is not None:
            if self.state is not None:
                self.state.mark_visited(url, "run")
            return cached.decode("utf-8", "replace")
        if self.state is not None and self.state.is_visited(url):
            self._refused += 1
            self._last_refusal = "already-settled"
            self.logbook.event("page-refused", url=url, reason="already-settled")
            return None
        response = self._door(url)
        if response.status != 200:
            return None
        if self.state is not None:
            self.state.mark_visited(url, "run")
        return self._bodies[url].decode("utf-8", "replace")

    # -- the walk ---------------------------------------------------------

    def _dig(
        self,
        seed_url: str,
        seed_page: str,
        items: dict[str, AcquisitionItem],
        counts: dict[str, int],
    ) -> None:
        """Every page the seed implies, harvested as it is found.

        Each lane gets :meth:`_door` as its ``fetch`` and no governor of its own:
        one meter for the whole run, so a lane cannot spend past it and the page
        cap bounds the run rather than each lane separately. Pagination goes
        first — it is the cheapest way to see the rest of a gallery and the only
        lane that knows the gallery's own counter — and the order after it changes
        which pages survive a tight budget, never how many pages are read.
        """
        if self.max_pagination > 0:
            solver = PaginationSolver(
                self.targets, None, self._door, self.logbook, max_pages=self.max_pagination
            )
            for page_url, html in solver.crawl(seed_url, seed_page):
                if page_url == seed_url:
                    continue
                self._harvest(page_url, html, items, counts)

        if self.use_oracles:
            oracles = SitemapAndArchive(
                self.targets, None, self._door, self.logbook, max_hits=self.max_oracle_pages
            )
            try:
                hits = oracles.discover(seed_url, self.robots)
            except TechniqueRefused as refusal:
                self.logbook.event(
                    "lane-refused", url=seed_url, technique=refusal.technique,
                    reason=refusal.decision.reason,
                )
                hits = []
            for hit in hits:
                if hit.url == seed_url:
                    continue
                html = self._read_page(hit.url)
                if html is None:
                    continue
                self._harvest(hit.url, html, items, counts)

        if self.max_links > 0 and self.max_depth > 0:
            graph = LinkGraph(
                self.targets, self._door, self.logbook,
                max_depth=self.max_depth, max_pages=self.max_links,
            )
            for edge in graph.frontier(seed_url, seed_page, self.state):
                if edge.url == seed_url:
                    continue
                html = self._read_page(edge.url)
                if html is None:
                    continue
                self._harvest(edge.url, html, items, counts)

    def _harvest(
        self,
        page_url: str,
        html: str,
        items: dict[str, AcquisitionItem],
        counts: dict[str, int],
    ) -> None:
        """Every FIND lane over one document. A refused lane is skipped, not fatal."""
        for _name, lane in self._lanes:
            try:
                findings = list(lane(html, page_url))
            except TechniqueRefused as refusal:
                self.logbook.event(
                    "lane-refused", url=page_url, technique=refusal.technique,
                    reason=refusal.decision.reason,
                )
                continue
            for finding in findings:
                self._accept(finding, page_url, items, counts)

    def _accept(
        self,
        finding: Finding,
        page_url: str,
        items: dict[str, AcquisitionItem],
        counts: dict[str, int],
    ) -> None:
        self._findings += 1
        if finding.url in items:
            # First lane to name a URL wins; a run does not list one media twice.
            return
        if not visible(finding.url, self.targets):
            self._refuse(finding.url, "media-not-in-allowlist")
            return
        counts[finding.technique] = counts.get(finding.technique, 0) + 1
        session = None
        headers: tuple[tuple[str, str], ...] = (("Referer", page_url),)
        if self.rider is not None:
            session = self.rider.session_for(finding.url)
            headers = tuple(self.rider.headers(finding.url, referer=page_url))
        items[finding.url] = AcquisitionItem(
            url=finding.url,
            headers=headers,
            referer=page_url,
            session=session.host if session is not None else None,
            title=finding.title,
        )

    def _build_lanes(self) -> tuple[tuple[str, Lane], ...]:
        dom = DomDig(self.targets, self.logbook)
        hunter = ManifestHunter(self.targets, self.logbook)
        spelunker = StateSpelunker(self.targets, self.logbook)
        player = PlayerConfig(self.targets, self.logbook)
        return (
            ("dom_dig", dom.dig),
            ("manifest_hunter", hunter.hunt),
            ("state_spelunker", spelunker.spelunk),
            ("player_config", player.extract),
        )

    # -- bookkeeping ------------------------------------------------------

    def _reset(self) -> None:
        self._granted = 0
        self._read = 0
        self._refused = 0
        self._findings = 0
        self._halt = None
        self._detail = None
        self._last_refusal: str | None = None
        self._settled: set[str] = set()
        self._bodies: dict[str, bytes] = {}

    def _refuse(self, url: str, reason: str) -> None:
        self._refused += 1
        self._last_refusal = reason
        self.logbook.event("page-refused", url=url, reason=reason)

    def _halt_run(self, reason: str, url: str, detail: str | None = None) -> None:
        """Record the first terminal halt; a later one does not rewrite it."""
        if self._halt is None:
            self._halt = reason
            self._detail = f"{reason} at {url}" + (f": {detail}" if detail else "")
            self.logbook.event("run-halt", url=url, reason=reason)

def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()
