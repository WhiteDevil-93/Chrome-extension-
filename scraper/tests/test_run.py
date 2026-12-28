"""The run loop, end to end: a seed URL in, a widepipe-readable manifest out.

Every test here is a discrimination test for the loop itself, not for the lanes
it calls — each lane has its own suite. What only the loop can prove:

* the manifest a run emits is parsed by widepipe and names the media the page
  actually showed, which is the whole point of the handoff;
* a page the budget, the cap, or robots refused costs **zero requests** —
  proven by the fixture server's own hit counter, not by a log line;
* one meter governs every lane, so a lane cannot spend past the run's budget;
* a media URL on a host the operator never listed is dropped and the run
  continues — one off-list CDN does not throw away forty in-scope items;
* the credential rides as a session *hint*: the cookie value appears nowhere in
  what leaves the process.

Servers are loopback only, per the fixtures doctrine. The fixture router keys on
path alone, so anything with a query string is served by an injected fetch.
"""

from __future__ import annotations

from pathlib import Path

from _servers import Response, Router, serve

from scraper.core.budget import Governor, Policy
from scraper.core.state import State
from scraper.digging._fetch import PageResponse
from scraper.run import RUN_LEDGER_PREFIX, DiscoveryRun
from scraper.session.bank import Cookie, SessionBank
from scraper.session.rider import SessionRider
from scraper.testing import DEV_OPTIN  # noqa: F401 - re-exported for the fixture
from scraper.toolkit import parse_manifest

COOKIE_VALUE = "operator-session-value-must-not-travel"
UNLISTED = "http://host-the-operator-never-listed.example/v.mp4"
OFF = "host-the-operator-never-listed"


def page(videos: tuple[str, ...], links: tuple[str, ...] = ()) -> Response:
    tags = "".join(f'<video src="{v}"></video>' for v in videos)
    anchors = "".join(f'<a href="{href}">more</a>' for href in links)
    return Response(
        200, f"<html><body>{tags}{anchors}</body></html>".encode(),
        {"Content-Type": "text/html; charset=utf-8"},
    )


def text(content: str) -> Response:
    return Response(200, content.encode(), {"Content-Type": "text/plain; charset=utf-8"})


def playlist(run, items, directory: Path, name: str = "run") -> str:
    manifest, _sidecar = run.emit(directory, name, items)
    return manifest.read_text(encoding="utf-8")


# -- the handoff itself -----------------------------------------------------


def test_a_seed_page_becomes_a_manifest_widepipe_can_read(targets_cfg, tmp_path):
    """The one test that says the pipeline exists: DOM media → parsed manifest.

    Without the loop this is unreachable — the writer is only ever called by a
    test that hand-builds its items.
    """
    routes = {"/watch/1": page(("/media/a.mp4",))}
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/watch/1"))

        assert [item.url for item in result.items] == [srv.url_for("/media/a.mp4")]
        assert result.report.halt == "finished"
        assert result.report.pages_read == 1
        assert result.report.by_technique == {"dom_dig": 1}

        manifest = playlist(run, result.items, tmp_path)
        parsed = parse_manifest(manifest, base_url=srv.url + "/")
        assert parsed.kind == "hls"
        assert parsed.resolved_media() == [srv.url_for("/media/a.mp4")]


# -- FIND: the lanes run together ------------------------------------------


def test_all_four_find_lanes_contribute_to_one_run(subscribed_cfg):
    """Nothing but the loop has ever run the lanes in combination.

    A page that confesses the same clip several ways — a <video> tag, a manifest
    reference, an SPA state blob, a player config — yields one item per distinct
    URL, and each lane's own technique is on the count.
    """
    routes = {
        "/": Response(
            200,
            html_doc(
                """
                <video src="https://media.test/a.mp4"></video>
                <video src="https://media.test/dup.mp4"></video>
                <script>var stream = "https://media.test/one.m3u8";</script>
                <script id="__NEXT_DATA__" type="application/json">{"props":{"video":\
{"url":"https://media.test/b.mp4"}}}</script>
                <script>jwplayer("p").setup({sources:[{file:"https://media.test/c.mp4"}]});
                 "https://media.test/dup.mp4";</script>
                """
            ),
        )
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(subscribed_cfg, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/"))

    urls = {item.url for item in result.items}
    assert urls == {
        "https://media.test/a.mp4",
        "https://media.test/b.mp4",
        "https://media.test/c.mp4",
        "https://media.test/dup.mp4",
        "https://media.test/one.m3u8",
    }
    assert len(result.items) == len(urls)
    assert set(result.report.by_technique) == {
        "dom_dig",
        "manifest_hunter",
        "state_spelunker",
        "player_config",
    }


def html_doc(inner: str) -> bytes:
    return f"<html><body>{inner}</body></html>".encode()


# -- DIG: pagination, oracles, link graph ----------------------------------


def _gallery(count: int) -> dict[str, Response]:
    """A path-dialect gallery: only page N's own links name page N+1."""
    routes: dict[str, Response] = {}
    for n in range(1, count + 1):
        links = tuple(f"/page/{m}" for m in (n + 1, n + 2) if m <= count)
        routes[f"/page/{n}"] = page((f"/media/{n}.mp4",), links)
    return routes


def test_pagination_reaches_pages_the_seed_never_linked(targets_cfg):
    """The gallery's own counter is the only thing that addresses page 4.

    Halving the loop's pagination allowance must shrink what it finds, which is
    what proves the loop — not an incidental link crawl — did the digging.
    """
    with serve(Router(routes=_gallery(4))) as srv:
        seed = srv.url_for("/page/1")
        wide = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        found = wide.discover(seed)
        narrow = DiscoveryRun(
            targets_cfg, use_oracles=False, max_links=0, max_pagination=1
        )
        fewer = narrow.discover(seed)

    assert found.report.halt == "finished"
    assert len(found) == 4
    assert fewer.report.items < found.report.items
    assert srv.router.count("/page/4") == 1


def test_the_sitemap_names_pages_the_seed_never_linked(targets_cfg):
    """The cheap oracle is a real door: a sitemap-only page still yields its item."""
    routes = {
        "/index": page(()),
        "/robots.txt": text("User-agent: *\nSitemap: /sitemap.xml\n"),
        "/sitemap.xml": Response(
            200,
            b"<urlset><url><loc>/watch/9</loc></url></urlset>",
            {"Content-Type": "application/xml"},
        ),
        "/watch/9": page(("/media/9.mp4",)),
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=True, max_links=0)
        result = run.discover(srv.url_for("/index"))

    assert srv.router.count("/watch/9") == 1
    assert [item.url for item in result.items] == [srv.url_for("/media/9.mp4")]


def test_the_link_graph_follows_detail_pages_to_its_depth_cap(targets_cfg):
    """Depth-capped expansion: the seed's link is read; its own link is not, at depth 1."""
    routes = {
        "/index": page((), ("/detail/1",)),
        "/detail/1": page(("/media/1.mp4",), ("/detail/2",)),
        "/detail/2": page(("/media/2.mp4",)),
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(
            targets_cfg, use_oracles=False, max_depth=1, max_links=10, max_pagination=0
        )
        result = run.discover(srv.url_for("/index"))

    assert [item.url for item in result.items] == [srv.url_for("/media/1.mp4")]
    assert srv.router.count("/detail/2") == 0


class QueryGallery:
    """A query-dialect gallery behind an injected fetch (the router keys on path)."""

    def __init__(self, base: str, count: int) -> None:
        self.base = base
        self.count = count
        self.urls: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        self.urls.append(url)
        path = url.rsplit("page=", 1)
        try:
            page_no = int(path[-1])
        except ValueError:
            return PageResponse(status=404)
        if not 1 <= page_no <= self.count:
            return PageResponse(status=404)
        links = "".join(
            f'<a href="{self.base}/gallery?page={m}">m</a>'
            for m in (page_no + 1, page_no + 2)
            if m <= self.count
        )
        body = f'<video src="{self.base}/media/{page_no}.mp4"></video>{links}'
        return PageResponse(200, html_doc(body))


def test_the_loop_hands_its_own_door_to_every_lane(subscribed_cfg):
    """A lane may only fetch what the run permitted.

    The solver walks a thirty-page gallery, which is more than the run's page
    cap, so the cap — not the solver's own counter, and not the budget — has to
    be what stops it. That proves the lane is spending the run's meter: a solver
    left on its own transport would keep walking past the cap.
    """
    base = "https://media.test"
    gallery = QueryGallery(base, 30)
    seed_html = (
        '<html><body><a href="https://media.test/gallery?page=2">a</a>'
        '<a href="https://media.test/gallery?page=3">b</a></body></html>'
    )
    run = DiscoveryRun(
        subscribed_cfg,
        fetch=gallery,
        # Six pages a minute is the default appetite, and it would stop this run
        # for the wrong reason; the cap is the thing under test.
        governor=Governor(policy=Policy(pages_per_min=100)),
        use_oracles=False,
        max_links=0,
        max_pagination=40,
    )
    result = run.discover(f"{base}/gallery?page=1", seed_html=seed_html)

    assert result.report.halt == "page-cap"
    assert result.report.pages_read == run.max_pages
    # exactly the granted pages, plus the one rules request the governor meters
    # and the run's page cap does not.
    assert len(gallery.urls) == run.max_pages + 1


# -- the gates: a refusal sends nothing ------------------------------------


def test_an_exhausted_budget_stops_the_run_and_costs_the_host_zero_requests(
    targets_cfg,
):
    """The governor's refusal is proven by the server, which never saw the page.

    Two grants, more appetite than that: the rules file spends one, the seed
    spends the other, page 2 is refused — so the fixture records exactly two
    hits and the run names the budget that stopped it.
    """
    governor = Governor(policy=Policy(pages_per_min=2))
    with serve(Router(routes=_gallery(6))) as srv:
        run = DiscoveryRun(
            targets_cfg,
            governor=governor,
            use_oracles=False,
            max_pagination=6,
            max_links=0,
        )
        result = run.discover(srv.url_for("/page/1"))

    assert result.report.halt == "budget-exhausted"
    assert result.report.pages_read == 1
    assert srv.router.count() == 2  # robots.txt + the seed, and nothing else


def test_a_robots_disallowed_page_is_never_requested(targets_cfg):
    """Not read, not fetched: the rules are obeyed with bytes, not good intent."""
    routes = {
        "/robots.txt": text("User-agent: *\nDisallow: /private/\n"),
        "/public": page(("/media/pub.mp4",), ("/private/x",)),
        "/private/x": page(("/media/priv.mp4",)),
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=10)
        result = run.discover(srv.url_for("/public"))

    assert [item.url for item in result.items] == [srv.url_for("/media/pub.mp4")]
    assert srv.router.count("/private/x") == 0
    assert result.report.pages_refused >= 1


def test_the_run_cap_bounds_every_lane_together(targets_cfg):
    """One cap for the whole run, so lanes cannot each read their own twenty pages."""
    routes = {"/index": page((), tuple(f"/p/{n}" for n in range(20)))}
    routes.update({f"/p/{n}": page((f"/media/{n}.mp4",)) for n in range(20)})
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(
            targets_cfg, use_oracles=False, max_links=20, max_pagination=0, max_pages=3
        )
        result = run.discover(srv.url_for("/index"))

    assert result.report.pages_read <= 3
    assert result.report.halt == "page-cap"
    # the rules file (1) plus at most the three granted pages: no lane slipped past.
    assert srv.router.count() <= 4


def test_off_allowlist_media_is_dropped_and_the_run_keeps_going(targets_cfg, tmp_path):
    """The site's mess is not the run's failure: one bad CDN, the rest still land."""
    routes = {
        "/watch": Response(
            200, html_doc(f'<video src="/media/in.mp4"></video><video src="{UNLISTED}">')
        )
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/watch"))

    assert [item.url for item in result.items] == [srv.url_for("/media/in.mp4")]
    assert result.report.halt == "finished"
    assert result.report.pages_refused >= 1
    assert OFF not in playlist(run, result.items, tmp_path)


# -- sessions: the credential never leaves --------------------------------


def test_a_session_travels_as_a_hint_and_never_as_a_cookie(subscribed_cfg, tmp_path):
    """The item names which session it needs; the manifest never carries the value."""
    bank = SessionBank()
    bank.put("media.test", [Cookie(name="sid", value=COOKIE_VALUE, domain=".media.test")])
    rider = SessionRider(bank, subscribed_cfg)
    routes = {"/watch": page(("https://media.test/media/a.mp4",))}
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(subscribed_cfg, rider=rider, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/watch"))
        assert [item.session for item in result.items] == ["media.test"]
        manifest = playlist(run, result.items, tmp_path)
        sidecar_text = (tmp_path / "run.sidecar.json").read_text(encoding="utf-8")

    for surface in (manifest, sidecar_text):
        assert COOKIE_VALUE not in surface
        assert "media.test" in surface


# -- resume ----------------------------------------------------------------


def test_a_resumed_run_reads_nothing_it_already_settled(targets_cfg, tmp_path):
    """Crash = pause: the second run picks up at the frontier, not from the top."""
    routes = {
        "/index": page(("/media/0.mp4",), ("/detail/1",)),
        "/detail/1": page(("/media/1.mp4",)),
    }
    with serve(Router(routes=routes)) as srv:
        state = State(tmp_path / "frontier.sqlite3")
        first = DiscoveryRun(targets_cfg, state=state, use_oracles=False, max_links=5)
        again = DiscoveryRun(targets_cfg, state=state, use_oracles=False, max_links=5)

        before = srv.router.count()
        warm = first.discover(srv.url_for("/index"))
        after_warm = srv.router.count()
        warm_ledger = state.kv_get(f"{RUN_LEDGER_PREFIX}127.0.0.1")

        cold = again.discover(srv.url_for("/index"))
        after_cold = srv.router.count()

    assert after_warm - before >= 2
    assert isinstance(warm_ledger, dict)
    assert warm_ledger["items"] == warm.report.items == 2
    assert warm_ledger["halt"] == "finished"

    assert cold.report.pages_read == 0
    assert cold.report.halt == "finished"
    # the rules file is re-read on its own TTL; no page is read twice.
    assert after_cold - after_warm <= 1
    assert srv.router.count("/index") == 1
    assert srv.router.count("/detail/1") == 1


# -- the door: what a page that lies about itself costs --------------------


def test_a_page_that_announces_itself_missing_is_not_read(targets_cfg):
    """A soft 404 — status 200 over an error document — is refused, not read.

    The site answers a dead channel path with 200 and a page whose own title
    says "404 Page not found". Counted as a read, the run would call that page
    settled, halt `finished`, and return nothing by luck; refused, it names the
    marker in the halt so the operator knows the seed was never a gallery.
    """
    routes = {
        "/channels/gone": Response(
            200,
            b"<html><head><title>404 Page not found</title></head>"
            b"<body><h1>404 Error Page</h1>"
            b'<video src="/media/a.mp4"></video></body></html>',
            {"Content-Type": "text/html; charset=utf-8"},
        )
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(targets_cfg, use_oracles=False, max_links=0)
        result = run.discover(srv.url_for("/channels/gone"))

    assert result.report.halt == "seed-unreadable"
    assert "soft-404" in result.report.detail
    assert result.report.pages_read == 0
    assert result.report.refusals.get("soft-404") == 1
    assert result.items == ()
    # the rules file and the seed once each: a refusal is not retried.
    assert srv.router.count() == 2


def test_refusals_are_counted_per_reason_not_just_in_total(targets_cfg):
    """The total says how many were refused; only the breakdown says which gate.

    One page-cap halt and one off-allowlist clip in a single run: without the
    per-reason ledger both are the same indistinguishable integer.
    """
    routes = {
        "/index": Response(
            200,
            html_doc(
                f'<video src="{UNLISTED}"></video>'
                + "".join(f'<a href="/p/{n}">p</a>' for n in range(1, 7))
            ),
            {"Content-Type": "text/html; charset=utf-8"},
        ),
        **{f"/p/{n}": page((f"/media/{n}.mp4",)) for n in range(1, 7)},
    }
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(
            targets_cfg, use_oracles=False, max_links=20, max_pagination=0, max_pages=2
        )
        result = run.discover(srv.url_for("/index"))

    refusals = result.report.refusals
    assert refusals["page-cap"] >= 1
    assert refusals["media-not-in-allowlist"] == 1
    assert sum(refusals.values()) == result.report.pages_refused


def test_a_handed_seed_body_costs_no_request_and_settles_the_second_time(targets_cfg, tmp_path):
    """That body is already paid for: cache it, mark the visit, spend nothing."""
    routes = {"/index": page(("/media/0.mp4",)), "/api/x": page(("/media/1.mp4",))}
    body = page(("/media/9.mp4",)).body
    with serve(Router(routes=routes)) as srv:
        state = State(tmp_path / "frontier.sqlite3")
        first = DiscoveryRun(targets_cfg, state=state, use_oracles=False, max_links=0)
        result = first.discover(srv.url_for("/index"), seed_html=body.decode())

        # pages_read counts door reads: the seed was handed over, so it is 0.
        assert result.report.pages_read == 0
        assert [item.url for item in result.items] == [srv.url_for("/media/9.mp4")]
        assert srv.router.count("/index") == 0
        # The seeded body is in the run's own cache: a second oracle for the same
        # page costs nothing rather than a grant.
        assert first._bodies.get(srv.url_for("/index")) is not None
        assert state.is_visited(srv.url_for("/index"))

        # And a resumed run handed the same body settles instead of re-harvesting.
        again = DiscoveryRun(targets_cfg, state=state, use_oracles=False, max_links=0)
        settled = again.discover(srv.url_for("/index"), seed_html=body.decode())
        assert settled.report.halt == "finished"
        assert settled.report.pages_read == 0



def test_pagination_pages_are_persisted_for_resume(targets_cfg, tmp_path):
    with serve(Router(routes=_gallery(3))) as srv:
        with State(tmp_path / "resume.sqlite3") as state:
            run = DiscoveryRun(
                targets_cfg, use_oracles=False, max_links=0, state=state)
            run.discover(srv.url_for("/page/1"))
            for number in (1, 2, 3):
                assert state.is_visited(srv.url_for(f"/page/{number}"))
