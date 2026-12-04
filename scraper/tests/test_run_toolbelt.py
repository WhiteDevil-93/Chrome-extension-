"""The two lanes the loop only reaches on an operator's input.

Every lane has its own suite; what only the run loop can prove is that it actually
*reaches* them, and that they are opt-in:

* **scroll driver** — a gallery whose paging button is a query dialect (?page=2)
  is driven to idle by the loop when ``scroll`` is on, and the media each round
  printed is attributed to ``scroll_driver``; with the flag off, those rounds are
  never walked (the crawl does not make an operator's paging guess silently);
* **api reflector** — a recorded GET the browser made replays through the session
  and whatever media came back is harvested; with no records handed over, the
  lane is absent and nothing replays.

Servers are loopback only, per the fixtures doctrine: the router keys on path, so
the query-dialect gallery rides an injected fetch and the recorded-GET replay rides
the fixture server itself (the reflector's own urllib transport).
"""

from __future__ import annotations

from _servers import Response, Router, serve

from scraper.digging._fetch import PageResponse
from scraper.run import DiscoveryRun
from scraper.testing import DEV_OPTIN  # noqa: F401 - re-exported for the fixture


def html_doc(inner: str) -> bytes:
    return f"<html><body>{inner}</body></html>".encode()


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


# -- scroll driver ----------------------------------------------------------


def test_scroll_on_walks_a_query_gallery_to_idle_and_blames_the_round_it_found_on(
    subscribed_cfg,
):
    """The loop drives the load-more feed; media from later rounds is credited to it."""
    base = "https://media.test"
    gallery = QueryGallery(base, 4)
    seed_html = html_doc(
        '<a href="https://media.test/gallery?page=2">a</a>'
        '<a href="https://media.test/gallery?page=3">b</a>'
    ).decode()
    run = DiscoveryRun(
        subscribed_cfg,
        fetch=gallery,
        governor=None,
        use_oracles=False,
        max_links=0,
        scroll=True,
    )
    result = run.discover(f"{base}/gallery?page=1", seed_html=seed_html)

    # The driver named a grammar from the page dialect and walked past the seed.
    assert result.report.by_technique.get("scroll_driver", 0) >= 1
    # It read more than the seed page: the rounds are walks, not a guess.
    assert result.report.pages_read > 1


def test_scroll_off_never_walks_the_query_dialect(subscribed_cfg):
    """Without the flag, the loop makes no paging guess: only the seed page is read."""
    base = "https://media.test"
    gallery = QueryGallery(base, 4)
    seed_html = html_doc(
        '<a href="https://media.test/gallery?page=2">a</a>'
        '<a href="https://media.test/gallery?page=3">b</a>'
    ).decode()
    run = DiscoveryRun(
        subscribed_cfg,
        fetch=gallery,
        governor=None,
        use_oracles=False,
        max_links=0,
        scroll=False,
    )
    result = run.discover(f"{base}/gallery?page=1", seed_html=seed_html)

    assert "scroll_driver" not in result.report.by_technique


# -- api reflector ----------------------------------------------------------


def test_a_recorded_get_replays_and_its_media_is_harvested(subscribed_cfg):
    """The browser's own API call, replayed once, yields the media it returned."""
    routes = {"/api/clip": Response(200, b"\x00\x00", {"Content-Type": "video/mp4"})}
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(
            subscribed_cfg,
            use_oracles=False,
            max_links=0,
            api_records=[srv.url_for("/api/clip")],
        )
        result = run.discover(srv.url_for("/watch/1"), seed_html="<html></html>")

        urls = {item.url for item in result.items}
        assert srv.url_for("/api/clip") in urls
        assert "api_reflector" in result.report.by_technique


def test_no_records_means_the_reflector_never_fires(subscribed_cfg):
    """A bare crawl replays nothing: the lane is absent until records are handed over."""
    routes = {"/api/clip": Response(200, b"\x00\x00", {"Content-Type": "video/mp4"})}
    with serve(Router(routes=routes)) as srv:
        run = DiscoveryRun(
            subscribed_cfg,
            use_oracles=False,
            max_links=0,
        )
        result = run.discover(srv.url_for("/watch/1"), seed_html="<html></html>")

        assert "api_reflector" not in result.report.by_technique
        # Nothing replayed: the clip route was never dialed.
        assert srv.router.count("/api/clip") == 0
