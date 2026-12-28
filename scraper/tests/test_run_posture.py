"""Posture at the accept step, where a finding becomes a download plan.

The lanes have their own suites and the loop has its own; what only this seam can
prove is what happens to an item as it is accepted:

* it carries the hotlink headers the CDN wants — page-scoped ``Referer``, and
  ``Origin`` when the media lives on a different origin than the page — and those
  headers reach the manifest, because the writer's ``acquisition_headers`` drops
  credentials and nothing else;
* an asset the dedup index can point at on disk is not handed off again, and the
  run still reads the page that named it (the skip is at accept, not at read);
* an expired signed URL is replaced by the one the page prints **without a second
  page read**, because the run is holding the body already — and a token that
  cannot be replaced is held back instead of queued up to fail elsewhere;
* the witness lane exists only when an operator hands over a browser.
"""

from __future__ import annotations

from _servers import Response, Router, serve

from scraper.core.logbook import Logbook
from scraper.digging._fetch import PageResponse
from scraper.output import COMPLETE, DedupStore
from scraper.run import DiscoveryRun
from scraper.testing import DEV_OPTIN  # noqa: F401 - re-exported for the fixture

SIGNED_PAGE = "https://media.test/watch/1"
STALE = (
    "https://media.test/hls/one.m3u8?Policy=oldpolicy&Signature=oldtoken"
    "&Key-Pair-Id=APKSTALE&Expires=1000"
)
FRESH = (
    "https://media.test/hls/one.m3u8?Policy=newpolicy&Signature=newtoken"
    "&Key-Pair-Id=APKFRESH&Expires=9999"
)


def header_map(item) -> dict[str, str]:
    return {name.lower(): value for name, value in item.headers}


class MintedPage:
    """One page on a signed host, printing whatever token it currently prints."""

    def __init__(self, *printed: str) -> None:
        self.printed = printed
        self.pages: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        if url.endswith("/robots.txt"):
            return PageResponse(200, b"User-agent: *\nAllow: /\n")
        self.pages.append(url)
        tags = "".join(f'<video src="{each}"></video>' for each in self.printed)
        return PageResponse(200, f"<html><body>{tags}</body></html>".encode())


# -- hotlink posture --------------------------------------------------------


def test_items_carry_the_referer_the_cdn_checks_and_origin_only_across_origins(targets_cfg):
    """Same-origin media gets a Referer; a CDN on another origin gets both.

    The old loop sent the page URL verbatim, which is the one shape a
    path-comparing guard rejects, and never sent ``Origin`` at all.
    """
    routes = {"/watch/ep4": Response(200, b'<video src="/media/a.mp4"></video>')}
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/watch/ep4"))
        same_origin = header_map(result.items[0])

    assert same_origin["referer"] == f"{srv.url}/watch/ep4"
    assert "origin" not in same_origin


def test_a_cdn_off_the_page_s_origin_gets_the_origin_header_too(targets_cfg):
    """``localhost`` and ``127.0.0.1`` are different origins to a guard."""
    routes = {"/watch": Response(200, b'<video src="http://localhost:9/media/a.mp4"></video>')}
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/watch"))
        headers = header_map(result.items[0])

    assert headers["origin"] == srv.url
    assert headers["referer"] == f"{srv.url}/watch"


def test_a_session_wins_where_it_spoke_and_posture_fills_the_rest(
    subscribed_cfg, tmp_path
):
    """The rider's own headers survive posture; the credential still never travels.

    The page is on one host and the CDN on another, so the CDN is owed an
    ``Origin`` the rider never sent — and the Cookie the rider did send is
    dropped by the writer, which strips credentials and nothing else.
    """
    from scraper.session.bank import Cookie, SessionBank
    from scraper.session.rider import SessionRider

    bank = SessionBank()
    bank.put("www.test", [Cookie(name="sid", value="operator-value-never-travels",
                                 domain=".www.test")])
    rider = SessionRider(bank, subscribed_cfg)
    run = DiscoveryRun(
        subscribed_cfg,
        fetch=MintedPage("https://www.test/cdn/a.m3u8"),
        rider=rider,
        use_oracles=False,
        max_links=0,
    )
    result = run.discover(SIGNED_PAGE)
    headers = header_map(result.items[0])

    assert headers["origin"] == "https://media.test"
    assert headers["referer"] == SIGNED_PAGE
    assert "cookie" in headers, "the item is what the rider built, posture added to it"
    manifest, sidecar = run.emit(tmp_path, "posture", result.items)
    surfaces = manifest.read_text(encoding="utf-8") + sidecar.read_text(encoding="utf-8")
    assert "operator-value-never-travels" not in surfaces
    assert "referer" in surfaces


# -- the dedup index --------------------------------------------------------


def test_an_asset_the_index_can_point_at_is_not_handed_off_again(targets_cfg, tmp_path):
    """Known bytes on disk: the finding is dropped, the page is still read.

    Skipping at read time would look the same in the item count and would be
    wrong — the page may name assets nobody has yet.
    """
    routes = {
        "/watch": Response(
            200,
            b'<video src="/media/a.mp4"></video><video src="/media/b.mp4"></video>',
        )
    }
    with serve(Router(routes=routes)) as srv, DedupStore(
        tmp_path / "dedup.sqlite3"
    ) as index:
        known = srv.url_for("/media/a.mp4")
        artifact = tmp_path / "library" / "a.mp4"
        artifact.parent.mkdir(parents=True, exist_ok=True)
        artifact.write_bytes(b"\0" * 4096)
        index.remember(known, size=4096, path="library/a.mp4", status=COMPLETE)
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0, dedup=index)
        first = run.discover(srv.url_for("/watch"))
        logbook_reasons = [line.get("reason") for line in run.logbook.lines()]

    assert [item.url for item in first.items] == [srv.url_for("/media/b.mp4")]
    assert first.report.deduped == 1
    assert srv.router.count("/watch") == 1, "the skip is at accept, not at read"
    assert "dedup-hit" in logbook_reasons


def test_a_run_remembers_what_it_handed_off_without_claiming_it_is_download(
    targets_cfg, tmp_path
):
    """The run's entry says "queued", and a queued entry suppresses nothing.

    Believing our own handoff would be the index's favourite lie: one failed
    fetch and the asset is invisible to every later run.
    """
    routes = {"/watch": Response(200, b'<video src="/media/a.mp4"></video>')}
    with serve(Router(routes=routes)) as srv, DedupStore(tmp_path / "dedup.sqlite3") as index:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0, dedup=index)
        first = run.discover(srv.url_for("/watch"))
        media = first.items[0].url

        again = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0, dedup=index)
        second = again.discover(srv.url_for("/watch"), seed_html="<html></html>")
        entry = index.entry(media)

    assert entry is not None and entry.status == "queued"
    assert second.report.deduped == 0 and len(second.items) == 0


# -- the signature ladder ---------------------------------------------------


def test_an_expired_token_is_replaced_from_the_page_without_reading_it_twice(subscribed_cfg):
    """The run is standing in the page that minted the token, so the read is free.

    ``pages`` counts the injected transport's page reads: one, for the seed. A
    ladder that fetched its own copy of the document would cost a grant here and
    a request there, and the report would still say "finished".
    """
    minted = MintedPage(STALE, FRESH)
    run = DiscoveryRun(
        subscribed_cfg,
        fetch=minted,
        use_oracles=False,
        max_links=0,
        refresh_signatures=True,
        clock=lambda: 2000.0,
    )
    result = run.discover(SIGNED_PAGE)

    assert [item.url for item in result.items] == [FRESH]
    assert result.report.refreshed == 1 and result.report.stale_signed == 0
    assert minted.pages == [SIGNED_PAGE]


def test_a_token_that_cannot_be_replaced_is_held_back_not_queued(subscribed_cfg):
    """The page still prints the dead token, so the manifest gets no dead URL.

    The count is the point: a run that handed it off anyway would report a
    success and the pipeline would discover the truth an hour later.
    """
    minted = MintedPage(STALE)
    run = DiscoveryRun(
        subscribed_cfg,
        fetch=minted,
        use_oracles=False,
        max_links=0,
        refresh_signatures=True,
        clock=lambda: 2000.0,
    )
    result = run.discover(SIGNED_PAGE)

    assert result.report.stale_signed == 1
    assert result.report.items == 0
    assert result.report.halt == "finished"


def test_the_ladder_is_off_unless_the_operator_asks_for_it(subscribed_cfg):
    """Opt-in: every rung costs a page read, and not every site signs its URLs."""
    minted = MintedPage(STALE)
    run = DiscoveryRun(
        subscribed_cfg, fetch=minted, use_oracles=False, max_links=0, clock=lambda: 2000.0
    )
    result = run.discover(SIGNED_PAGE)

    assert [item.url for item in result.items] == [STALE]
    assert result.report.refreshed == 0 and result.report.stale_signed == 0


# -- the witness lane -------------------------------------------------------


def test_the_witness_lane_runs_only_when_a_browser_hands_one_over(targets_cfg):
    """No browser, no lane — and no lane silently reporting an empty page either."""
    routes = {"/watch": Response(200, b'<video src="/media/a.mp4"></video>')}
    with serve(Router(routes=routes)) as srv:
        plain = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        quiet = plain.discover(srv.url_for("/watch"))

        def browser(page_url: str):
            return [{"url": f"{srv.url}/player/asked.mp4", "status": 200}]

        watched = DiscoveryRun(
            targets_cfg, use_oracles=False, max_links=0, witness=browser
        ).discover(srv.url_for("/watch"))

    assert "viewer_emulation" not in quiet.report.by_technique
    assert watched.report.by_technique.get("viewer_emulation") == 1
    assert srv.url_for("/player/asked.mp4") in [item.url for item in watched.items]


def test_a_witness_that_never_returns_observed_media_costs_nothing(targets_cfg):
    """A browser that fetched no media is a normal page, not a failed run."""
    routes = {"/watch": Response(200, b'<video src="/media/a.mp4"></video>')}
    logbook = Logbook()
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(
            targets_cfg, use_oracles=False, max_links=0, witness=lambda page: [], logbook=logbook
        )
        result = run.discover(srv.url_for("/watch"))

    assert [item.url for item in result.items] == [srv.url_for("/media/a.mp4")]
    assert result.report.halt == "finished"


# -- rate discipline (the bypass that auto-engages) -------------------------


def test_a_429_off_one_page_holds_the_next_page_on_that_host_off_unsent(targets_cfg):
    """Rate discipline is always on: a 429 stops the *next* same-host page before it
    is even fetched, so the run pays for nothing the origin already refused.
    """
    logbook = Logbook()
    seed_html = b'<a href="/two">t</a><a href="/three">t</a>'
    asked: list[str] = []

    def fetch(url: str) -> PageResponse:
        if url.endswith("/robots.txt"):
            return PageResponse(200, b"User-agent: *\nAllow: /\n")
        asked.append(url)
        # The first content page answers with a rate-limit stop sign; the rest
        # would answer 200 if they were ever sent.
        if url.endswith("/two"):
            return PageResponse(429)
        return PageResponse(200, b"<html></html>")

    with serve(Router(routes={})) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, logbook=logbook, fetch=fetch)
        result = run.discover(srv.url_for("/seed"), seed_html=seed_html.decode())

    # /two was fetched (it raised the 429); /three never was — refused unsent under
    # the host's own stop sign. robots is a separate metered read, not a page.
    assert any(u.endswith("/two") for u in asked)
    assert not any(u.endswith("/three") for u in asked)
    assert result.report.refusals.get("rate-limit", 0) >= 1


def test_a_5xx_backs_off_with_the_capped_curve_not_a_silent_retry(targets_cfg):
    """A dead server (503) records a backoff wait, so the host is held off too."""
    logbook = Logbook()
    asked: list[str] = []

    def fetch(url: str) -> PageResponse:
        if url.endswith("/robots.txt"):
            return PageResponse(200, b"User-agent: *\nAllow: /\n")
        asked.append(url)
        if url.endswith("/boom"):
            return PageResponse(503)
        return PageResponse(200, b"<html></html>")

    seed_html = b'<a href="/boom">t</a><a href="/after">t</a>'
    with serve(Router(routes={})) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, logbook=logbook, fetch=fetch)
        result = run.discover(srv.url_for("/seed"), seed_html=seed_html.decode())

    assert any(u.endswith("/boom") for u in asked)
    # The 5xx put the host under a backoff window, so /after is refused unsent.
    assert not any(u.endswith("/after") for u in asked)
    assert result.report.refusals.get("rate-limit", 0) >= 1
