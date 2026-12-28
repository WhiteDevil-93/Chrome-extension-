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

Three postures are bolted on at the accept step, because that is where a
finding becomes something the acquisition pipeline will spend money on: hotlink
headers on every item (:mod:`scraper.posture.referer_posture`), an optional
:index:`dedup` index that waves away assets this machine already has, and an
optional ladder that replaces an expired signed URL with the one the page prints
now (:mod:`scraper.posture.sig_refresh`). The witness lane is reachable here too,
but only when the operator hands over a browser.
"""

from __future__ import annotations

import re
import time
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
from .detectors.api_reflector import ApiReflector, RecordedRequest
from .detectors.base import TechniqueRefused, is_ad_url
from .digging import LinkGraph, PaginationSolver, ScrollDriver, SitemapAndArchive
from .digging._fetch import MAX_PAGE_BYTES, Fetch, PageResponse, page_fetch
from .digging.link_graph import extract_links
from .digging.scroll_driver import ScrollOutcome
from .output import AcquisitionItem, DedupStore, Handoff, ManifestWriter, item_entry
from .posture import SignatureRefresh, is_expired, is_signed, with_posture
from .posture.range_discipline import RATE_LIMITED, Pacer
from .posture.viewer_emulation import NO_BROWSER, NoBrowser, ViewerEmulation, browser_witness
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

# What a page says about itself when the status line lied. Soft 404s answer 200 —
# the door has nothing to refuse — so the page's own announcement is the only
# evidence there is. Kept to the two elements a site writes the human-facing
# message into, and only the matched marker survives the check, never the body.
SOFT_404_MARKERS = ("404", "not found", "no longer available")
_MESSAGE_ELEMENTS = (
    re.compile(r"<title[^>]*>(.*?)</title>", re.DOTALL),
    re.compile(r"<h1[^>]*>(.*?)</h1>", re.DOTALL),
)


def soft_404_marker(body: bytes) -> str | None:
    """The marker by which a 200 page announces itself missing, or None.

    Only ``<title>`` and the first ``<h1>`` are read: those are where a site puts
    the message a visitor is meant to see, while ordinary content is free to
    mention a number or the phrase in passing. The cost of trusting the page's
    own announcement is that a real page *titled* after 404 is refused too — the
    reason the marker is named in the refusal rather than the page dropped
    silently.
    """
    document = body.decode("utf-8", "replace").lower()
    for pattern in _MESSAGE_ELEMENTS:
        found = pattern.search(document)
        if not found:
            continue
        text = re.sub(r"<[^>]+>", " ", found.group(1))
        for marker in SOFT_404_MARKERS:
            if marker in text:
                return marker
    return None

Lane = Callable[[str, str], Iterable[Finding]]


@dataclass(frozen=True)
class RunReport:
    """What one discovery run did, and the one reason it stopped."""

    seed: str
    pages_read: int = 0
    pages_refused: int = 0
    # Refusals counted per reason, so "22 refused" can be answered with *why*
    # without re-running the walk against someone's log retention.
    refusals: dict[str, int] = field(default_factory=dict)
    findings: int = 0
    items: int = 0
    by_technique: dict[str, int] = field(default_factory=dict)
    # Already in the dedup index with an artefact behind it, so not handed off
    # again. Free: no budget spent, no manifest line written.
    deduped: int = 0
    # A signed URL whose token had expired and could not be replaced from its
    # page. Held back rather than handed off: a manifest of 403s is a queue of
    # retries nobody asked for.
    stale_signed: int = 0
    # Expired signed URLs the ladder replaced with the token the page prints now.
    refreshed: int = 0
    halt: str = "finished"
    detail: str | None = None

    def ledger(self) -> dict[str, object]:
        """The record a resumed run reads back out of the state file."""
        return {
            "seed": self.seed,
            "pages_read": self.pages_read,
            "pages_refused": self.pages_refused,
            "refusals": dict(self.refusals),
            "items": self.items,
            "deduped": self.deduped,
            "stale_signed": self.stale_signed,
            "refreshed": self.refreshed,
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
        scroll: bool = False,
        dedup: DedupStore | None = None,
        refresh_signatures: bool = False,
        api_records: Iterable[object] | None = None,
        witness: object | None = None,
        clock: Callable[[], float] = time.time,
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
        # Scroll is opt-in like the ladder and the witness: driving a load-more
        # feed spends pages on an operator's guess about the site's paging, which
        # a crawl should not make silently for someone else's gallery.
        self.scroll = bool(scroll)
        self.dedup = dedup
        # The ladder needs a clock of its own: "is this token expired?" is a
        # question about a moment, and a run that answers it with a fresh
        # time.time() per URL can disagree with itself.
        self.clock = clock
        self.writer = ManifestWriter(targets)
        self._lanes: tuple[tuple[str, Lane], ...] = self._build_lanes()
        # Off unless asked for. Both of these cost the run something the plain
        # loop does not: the ladder re-reads the page that minted a dead token,
        # and a witness runs a browser. Neither is a default for someone
        # else's site.
        # Rate discipline is always on, like the governor: a host that answers
        # 429 or 5xx gets its socket slowed before the walk pays for another page,
        # because hammering a rate-limited origin until it answers spends grants
        # the origin already refused. No opt-in flag — slowing down is never wrong.
        self.pacer = Pacer(logbook=self.logbook, clock=self.clock)
        self._rate_waits: dict[str, float] = {}
        # Replay-the-page's-own-APIs lane, present only when the operator hands
        # over recorded GETs (a CDP recorder's output). Like the witness it needs
        # traffic the server never saw, so it is not a default for a bare crawl.
        self.api_records: tuple[RecordedRequest, ...] = (
            tuple(self._as_record(r) for r in api_records) if api_records is not None else ()
        )
        self.signature_refresh: SignatureRefresh | None = None
        if refresh_signatures:
            self.signature_refresh = SignatureRefresh(
                targets,
                fetch=self._cached_fetch,
                # No governor here: this run's door does the metering, because
                # this run's door is also what keeps the page body it already read.
                governor=None,
                logbook=self.logbook,
                clock=self.clock,
                lanes=tuple(lane for _name, lane in self._lanes),
            )
        self.viewer: ViewerEmulation | None = None
        if witness is not None:
            # Wrapped so an operator's own listener — which yields response
            # objects, or dicts, or bare URLs — arrives as Observed.
            self.viewer = ViewerEmulation(targets, browser_witness(witness), self.logbook)
            self._lanes = self._lanes + (("viewer_emulation", self._watch),)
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

        if seed_html is not None:
            # The caller already holds this body: cache it so a later oracle for
            # the same page costs nothing, and record the visit so a resumed run
            # settles instead of re-harvesting what it has already done.
            self._bodies[seed_url] = seed_html.encode("utf-8")
            if self.state is not None and self.state.is_visited(seed_url):
                self._refuse(seed_url, "already-settled")
                seed_page = None
            else:
                if self.state is not None:
                    self.state.mark_visited(seed_url, "run")
                seed_page = seed_html
        else:
            seed_page = self._read_page(seed_url)
        if seed_page is None:
            if self._last_refusal == "already-settled":
                # Nothing left to do is a finished run, not a broken one.
                self._halt_run("finished", seed_url, "seed already settled")
            else:
                self._halt_run("seed-unreadable", seed_url, self._last_refusal)
        else:
            self._harvest(seed_url, seed_page, items, counts)
            if self.api_records:
                self._reflect_api(seed_url, items, counts)
            self._dig(seed_url, seed_page, items, counts)

        accepted = tuple(items.values())
        report = RunReport(
            seed=seed_url,
            pages_read=self._read,
            pages_refused=self._refused,
            refusals=dict(self._refusals),
            findings=self._findings,
            items=len(accepted),
            by_technique=dict(counts),
            deduped=len(self._dedup_hits),
            stale_signed=len(self._held_back),
            refreshed=len(self._rehashed),
            halt=self._halt or "finished",
            detail=(
                f"rate-waits={self._rate_waits}"
                if self._rate_waits
                else self._detail
            ),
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
        # Rate discipline first, before the grant is spent: a host still under its
        # own stop sign is refused unsent, so a rate-limited origin costs the run
        # nothing until the wait has actually elapsed.
        if not self.pacer.ready(host):
            wait = self.pacer.seconds_left(host)
            self._rate_waits[host] = max(self._rate_waits.get(host, 0.0), round(wait, 3))
            self._refuse(url, RATE_LIMITED)
            return PageResponse(status=0)
        try:
            self.governor.acquire(host, budget_mod.PAGE)
            byte_grant = self.governor.acquire(host, budget_mod.BYTES, cost=MAX_PAGE_BYTES)
        except BudgetExhausted as error:
            self._refuse(url, "budget-exhausted")
            self._halt_run("budget-exhausted", url, str(error))
            return PageResponse(status=0)
        self._granted += 1
        response = self.fetch(url)
        # M-52: the bytes grant is the transport's read cap, taken up front so a
        # refused read still pays for what it spent. The body is usually smaller;
        # return the difference so the daily byte window tracks bytes, not caps.
        actual = len(response.body) if response.body else 0
        if actual < MAX_PAGE_BYTES:
            self.governor.refund_grant(byte_grant, MAX_PAGE_BYTES - actual)
        # Record the stop sign the origin just raised, so the *next* page off this
        # host pays it. A 429 is the host naming a rate limit; a 5xx is its server
        # giving up, answered with our own capped backoff curve.
        if response.status == 429:
            self._rate_waits[host] = max(
                self._rate_waits.get(host, 0.0), round(self.pacer.block(host, self.pacer.base), 3)
            )
        elif response.status in (500, 502, 503, 504):
            self._rate_waits[host] = max(
                self._rate_waits.get(host, 0.0),
                round(self.pacer.backoff(host, attempt=2, reason=f"http-{response.status}"), 3),
            )
        if response.status == 200:
            marker = soft_404_marker(response.body)
            if marker is not None:
                # The bytes grant is already spent — the read happened, and the
                # run is honest about paying for it. What it does not get is the
                # page counted as read, the body cached for the harvest, or a
                # halt: one missing page is not a reason to stop a walk.
                self._refuse(url, "soft-404")
                return PageResponse(status=0)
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
            self._refuse(url, "already-settled")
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
            def record_page(url: str, _html: str) -> None:
                if self.state is not None:
                    self.state.mark_visited(url, "pagination")

            for page_url, html in solver.crawl(seed_url, seed_page, on_page=record_page):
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

        # Scroll driver: opt-in. Drive the same-host links the seed printed as
        # load-more feeds; each stops on its own named reason (idle/dead/cursorless).
        if self.scroll:
            for feed_url in _scroll_feeds(seed_page, seed_url):
                outcome = self._drive_scroll(feed_url)
                if outcome is None:
                    continue
                for item_url in outcome.items:
                    finding = Finding(
                        url=item_url,
                        technique="scroll_driver",
                        kind=None,
                        title=None,
                        meta={},
                    )
                    self._accept(finding, feed_url, items, counts)

    def _drive_scroll(self, feed_url: str) -> ScrollOutcome | None:
        """One load-more feed through the driver, or None if it refused outright."""
        driver = ScrollDriver(
            self.targets,
            None,
            self._door,
            self.logbook,
        )
        try:
            body = self._bodies.get(feed_url)
            return driver.drive(
                feed_url,
                seed_body=body.decode("utf-8", "replace") if body is not None else None,
            )
        except TechniqueRefused as refusal:
            self.logbook.event(
                "lane-refused", url=feed_url, technique="scroll_driver",
                reason=refusal.decision.reason,
            )
            return None

    def _api_transport(self, url: str, headers: tuple[tuple[str, str], ...]):
        """Replay through this run's confined transport, preserving session headers."""
        try:
            return self.fetch(url, headers=headers)
        except TypeError:
            # Custom operator/test fetchers may only accept a URL.
            return self.fetch(url)

    def _reflect_api(
        self,
        page_url: str,
        items: dict[str, AcquisitionItem],
        counts: dict[str, int],
    ) -> None:
        """Replay the page's recorded GETs once; accept whatever media came back."""
        reflector = ApiReflector(
            targets=self.targets,
            rider=self.rider,
            governor=None,
            transport=self._api_transport,
            logbook=self.logbook,
        )
        try:
            findings = reflector.reflect(self.api_records, page_url)
        except TechniqueRefused as refusal:
            self.logbook.event(
                "lane-refused", url=page_url, technique="api_reflector",
                reason=refusal.decision.reason,
            )
            return
        for finding in findings:
            self._accept(finding, page_url, items, counts)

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
        if is_ad_url(finding.url, page_url):
            self._refuse(finding.url, "ad-asset")
            return
        if finding.url in items:
            # First lane to name a URL wins; a run does not list one media twice.
            return
        if not visible(finding.url, self.targets):
            self._refuse(finding.url, "media-not-in-allowlist")
            return
        if self.dedup is not None and self.dedup.known(finding.url) is not None:
            # An asset this machine already has, with bytes behind it. Checked
            # before the counters and before the ladder: a known asset costs the
            # run nothing at all, not even a signature check.
            self._dedup_hits.add(finding.url)
            self.logbook.event("media-refused", url=finding.url, reason="dedup-hit")
            return
        resigned = self._resign(finding, page_url)
        if resigned is None:
            # A set, not a counter: four lanes can name the same dead token, and
            # the operator's question is how many assets were held back.
            self._held_back.add(finding.url)
            return
        finding = resigned
        counts[finding.technique] = counts.get(finding.technique, 0) + 1
        session = None
        headers: tuple[tuple[str, str], ...] = ()
        if self.rider is not None:
            session = self.rider.session_for(finding.url)
            headers = tuple(self.rider.headers(finding.url, referer=page_url))
        item = AcquisitionItem(
            url=finding.url,
            headers=headers,
            referer=page_url,
            session=session.host if session is not None else None,
            title=finding.title,
        )
        # Hotlink posture, applied last so nothing here overwrites what the
        # session chose: a media URL that plays in the player 403s at a fetch
        # that names no page, and a CDN that lives off the page's origin wants
        # the Origin header beside it.
        item = with_posture(item)
        if self.dedup is not None:
            # Status "queued": the run describes what it handed off, not what it
            # downloaded. Claiming "complete" here would be the index's favourite
            # lie — one failed fetch and the asset is gone from every later run.
            # The field list is the output package's, so "what the index keeps" is
            # decided in one place and never includes a header.
            self.dedup.remember(**item_entry(item))
        items[finding.url] = item

    def _resign(self, finding: Finding, page_url: str) -> Finding | None:
        """Replace a dead token with the page's current one, or drop the URL.

        None means "expired and nothing fresher": handing a stale token to the
        acquisition pipeline is a promise the manifest cannot keep, and the
        report says how many were held back rather than letting them queue up to
        fail somewhere else.
        """
        ladder = self.signature_refresh
        if (
            ladder is None
            or not is_signed(finding.url)
            or not is_expired(finding.url, self.clock())
        ):
            return finding
        result = ladder.refresh(finding.url, page_url)
        if not result.refreshed:
            return None
        self._rehashed.add(result.stale_url)
        return Finding(
            url=result.url,
            technique=finding.technique,
            kind=finding.kind,
            title=finding.title,
            meta=finding.meta,
        )

    def _watch(self, _html: str, page_url: str) -> list[Finding]:
        """The witness lane: what the page fetched, when a browser was supplied.

        The document in hand is ignored on purpose — this lane does not read it.
        A missing browser is logged and skipped rather than ending the walk, so
        one lane's absence does not cost the run what the other four found.
        """
        assert self.viewer is not None
        try:
            return list(self.viewer.observe(page_url))
        except NoBrowser:
            self.logbook.event("lane-refused", url=page_url, technique="viewer_emulation",
                               reason=NO_BROWSER)
            return []

    def _cached_fetch(self, url: str) -> PageResponse:
        """The body this run already read, or one page through the door.

        The ladder wants the page that minted the dead token, which in the
        ordinary case is the page the run is standing in — so the read is free
        and spends no second grant.
        """
        cached = self._bodies.get(url)
        if cached is not None:
            return PageResponse(200, cached)
        return self._door(url)

    def _as_record(self, record: object) -> RecordedRequest:
        """Coerce an operator's recorded request (dict or object) to RecordedRequest."""
        if isinstance(record, RecordedRequest):
            return record
        if isinstance(record, dict):
            return RecordedRequest(
                url=str(record["url"]),
                method=str(record.get("method", "GET")),
                referer=record.get("referer"),
            )
        # A bare URL string is the common operator shorthand.
        return RecordedRequest(url=str(record))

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
        self._dedup_hits: set[str] = set()
        self._held_back: set[str] = set()
        self._rehashed: set[str] = set()
        self._halt = None
        self._detail = None
        self._last_refusal: str | None = None
        self._refusals: dict[str, int] = {}
        self._settled: set[str] = set()
        self._bodies: dict[str, bytes] = {}

    def _refuse(self, url: str, reason: str) -> None:
        self._refused += 1
        self._last_refusal = reason
        self._refusals[reason] = self._refusals.get(reason, 0) + 1
        self.logbook.event("page-refused", url=url, reason=reason)

    def _halt_run(self, reason: str, url: str, detail: str | None = None) -> None:
        """Record the first terminal halt; a later one does not rewrite it."""
        if self._halt is None:
            self._halt = reason
            self._detail = f"{reason} at {url}" + (f": {detail}" if detail else "")
            self.logbook.event("run-halt", url=url, reason=reason)

def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()


def _scroll_feeds(html: str, base_url: str, limit: int = 3) -> tuple[str, ...]:
    """Same-host links the seed printed, as candidate load-more feeds.

    A gallery's paging button is a same-origin link whose siblings differ only in
    a counter (?page=2, ?offset=40). The driver names that grammar itself from the
    exemplars it finds, so this lane only has to hand it plausible seeds: distinct
    same-host links, in document order. Off-allowlist and cross-host links are
    dropped here so the driver only ever sees addresses the run already permits;
    the allowlist guard runs again inside the driver before any byte is sent.
    """
    seed_host = _host(base_url)
    seen: set[str] = set()
    feeds: list[str] = []
    for link in extract_links(html, base_url):
        if link in seen or _host(link) != seed_host:
            continue
        seen.add(link)
        feeds.append(link)
    return tuple(feeds[:limit])
