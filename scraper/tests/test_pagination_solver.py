"""Counting with the gallery: inferred dialects, declared successors, polite halts.

The discriminations here are the ones the design was built for: a step is
*measured* from two exemplars rather than assumed (``?offset=`` galleries step
by 20, and a walker that assumed 1 would refetch page one twenty times), a lone
exemplar proves nothing, a counter-shaped parameter that is not a page parameter
is not incremented at all, a 200 that repeats a body we already read is the
generator gallery and halts like a 404 does, and the governor's refusal costs
the host zero requests.
"""

from __future__ import annotations

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import BudgetExhausted, Governor, Policy
from scraper.core.logbook import Logbook
from scraper.digging._fetch import PageResponse
from scraper.digging.pagination_solver import PaginationSolver, infer_grammar
from scraper.testing import make_targets  # noqa: F401 - kept for the fixture's shape


class Recorder:
    """An injected fetch keyed by full URL, recording every URL it was asked for."""

    def __init__(self, pages: dict[str, str]) -> None:
        self.pages = pages
        self.urls: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        self.urls.append(url)
        body = self.pages.get(url)
        if body is None:
            return PageResponse(status=404)
        return PageResponse(status=200, body=body.encode())


def listing(urls: list[str]) -> str:
    return "<html>" + "".join(f'<a href="{u}">i</a>' for u in urls) + "</html>"


def test_a_query_dialect_is_counted_with_the_step_the_site_proved(subscribed_cfg) -> None:
    seed = "https://media.test/gallery?page=1"
    pages = {
        seed: listing(["?page=2", "?page=3"]),
        "https://media.test/gallery?page=2": listing(["?page=3", "?page=4"]),
        "https://media.test/gallery?page=3": listing(["?page=4", "?page=5"]),
        "https://media.test/gallery?page=4": listing(["?page=5", "?page=6"]),
    }
    fetch = Recorder(pages)

    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch).crawl(seed, pages[seed])

    assert [url for url, _ in walked] == [
        "https://media.test/gallery?page=1",
        "https://media.test/gallery?page=2",
        "https://media.test/gallery?page=3",
        "https://media.test/gallery?page=4",
    ]
    # The walk stopped at the 404, not at a round-number ceiling: page 5 was
    # asked for once, and nothing after it was.
    assert fetch.urls == [
        "https://media.test/gallery?page=2",
        "https://media.test/gallery?page=3",
        "https://media.test/gallery?page=4",
        "https://media.test/gallery?page=5",
    ]


def test_an_offset_gallery_steps_twenty_because_two_exemplars_said_so(subscribed_cfg) -> None:
    seed = "https://media.test/gallery?offset=0"
    grammar = infer_grammar([seed, "https://media.test/gallery?offset=20"])
    assert grammar is not None
    assert (grammar.style, grammar.name, grammar.step) == ("offset", "offset", 20)
    assert grammar.successor(seed, 2) == "https://media.test/gallery?offset=20"
    assert grammar.successor(seed, 3) == "https://media.test/gallery?offset=40"


def test_the_path_dialect_is_read_from_the_path_it_prints(subscribed_cfg) -> None:
    grammar = infer_grammar(
        [
            "https://media.test/gallery/page/1",
            "https://media.test/gallery/page/2",
            "https://media.test/gallery/page/3",
        ]
    )
    assert grammar is not None
    assert (grammar.style, grammar.first_value, grammar.step) == ("path", 1, 1)
    assert grammar.successor("https://media.test/gallery/page/1", 2) == (
        "https://media.test/gallery/page/2"
    )
    # A second dialect on the same host is a second grammar, not a merged one:
    # ``indexN.html`` has its own shape and its own count.
    numbered = infer_grammar(
        ["https://media.test/other/index6.html", "https://media.test/other/index7.html"]
    )
    assert numbered is not None
    assert numbered.successor("https://media.test/other/index6.html", 2) == (
        "https://media.test/other/index7.html"
    )


def test_a_path_walk_anchors_on_the_page_we_are_standing_on(subscribed_cfg) -> None:
    """The seed is evidence. Dropping it would start the walk a page too late."""
    seed = "https://media.test/gallery/page/1"
    pages = {
        seed: listing(["/gallery/page/2", "/gallery/page/3"]),
        "https://media.test/gallery/page/2": listing(["/gallery/page/3"]),
        "https://media.test/gallery/page/3": listing([]),
    }
    fetch = Recorder(pages)

    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch).crawl(seed, pages[seed])

    assert [url for url, _ in walked] == [
        seed,
        "https://media.test/gallery/page/2",
        "https://media.test/gallery/page/3",
    ]


def test_one_exemplar_is_a_coincidence_and_the_dig_says_so(subscribed_cfg) -> None:
    seed = "https://media.test/gallery"
    pages = {seed: listing(["?page=2"])}
    fetch = Recorder(pages)
    logbook = Logbook()

    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch, logbook=logbook).crawl(
        seed, pages[seed]
    )

    assert [url for url, _ in walked] == [seed]
    assert fetch.urls == []
    unknown = [e for e in logbook.tail(20) if e["kind"] == "pagination-unknown"]
    assert unknown[0]["reason"] == "no-two-exemplars"


def test_a_counter_shaped_parameter_that_never_counted_is_not_incremented(subscribed_cfg) -> None:
    """``?sort=2`` and ``?sort=3`` are two sort orders, not two pages."""
    assert infer_grammar(["https://media.test/g?sort=2", "https://media.test/g?sort=3"]) is None
    # And a page parameter with an uneven gap is not trusted as a counter either.
    assert infer_grammar(
        [
            "https://media.test/g?page=1",
            "https://media.test/g?page=2",
            "https://media.test/g?page=4",
        ]
    ) is None


def test_a_generator_gallery_halts_on_repetition_not_on_hope(subscribed_cfg) -> None:
    """The soft-404 gallery: 200 forever, and always the same body."""
    seed = "https://media.test/gallery?page=1"
    same = listing(["?page=2", "?page=3"])
    fetch = Recorder({seed: same, "https://media.test/gallery?page=2": same})
    logbook = Logbook()

    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch, logbook=logbook).crawl(
        seed, same
    )

    assert [url for url, _ in walked] == [seed]
    assert fetch.urls == ["https://media.test/gallery?page=2"]
    halts = [e for e in logbook.tail(20) if e["kind"] == "pagination-halt"]
    assert halts[0]["reason"] == "repetition"


def test_a_declared_next_is_taken_when_there_is_no_counting_system(subscribed_cfg) -> None:
    seed = "https://media.test/feed"
    pages = {
        seed: '<html><a rel="next" href="/feed?after=abc">more</a></html>',
        "https://media.test/feed?after=abc": '<html><a rel="next" href="/feed?after=def">m</a></html>',
        "https://media.test/feed?after=def": "<html>end of the line</html>",
    }
    fetch = Recorder(pages)

    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch).crawl(seed, pages[seed])

    assert [url for url, _ in walked] == [
        seed,
        "https://media.test/feed?after=abc",
        "https://media.test/feed?after=def",
    ]


def test_a_declared_next_off_the_allowlist_stops_the_walk_and_sends_nothing(subscribed_cfg) -> None:
    seed = "https://media.test/feed"
    pages = {seed: '<html><a rel="next" href="https://elsewhere.example/feed">more</a></html>'}
    fetch = Recorder(pages)
    logbook = Logbook()

    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch, logbook=logbook).crawl(
        seed, pages[seed]
    )

    assert [url for url, _ in walked] == [seed]
    assert fetch.urls == []
    halts = [e for e in logbook.tail(20) if e["kind"] == "pagination-halt"]
    assert halts[0]["reason"] == "off-allowlist"


def test_the_declared_chain_halts_at_the_page_cap(subscribed_cfg) -> None:
    """A feed that always names another page still stops when the budget does."""
    seed = "https://media.test/feed"
    cursor = [0]

    def following(url: str) -> PageResponse:
        cursor[0] += 1
        return PageResponse(
            status=200,
            body=f'<html>page {cursor[0]}<a rel="next" href="?after={cursor[0]}">m</a></html>'.encode(),
        )

    asked: list[str] = []

    def fetch(url: str) -> PageResponse:
        asked.append(url)
        return following(url)

    logbook = Logbook()
    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch, logbook=logbook,
                              max_pages=4).crawl(
        seed, '<html><a rel="next" href="?after=0">m</a></html>'
    )

    assert len(walked) == 4
    halts = [e for e in logbook.tail(20) if e["kind"] == "pagination-halt"]
    assert halts[-1]["reason"] == "max-pages"


def test_the_governor_cannot_be_bypassed(subscribed_cfg) -> None:
    router = Router(
        routes={
            "/gallery": Response(
                200, listing(["?page=2", "?page=3"]).encode(), {"Content-Type": "text/html"}
            )
        }
    )
    with serve(router) as server:
        seed = server.url_for("/gallery")
        solver = PaginationSolver(
            targets=subscribed_cfg,
            governor=Governor(Policy(pages_per_min=1)),
        )
        with pytest.raises(BudgetExhausted) as raised:
            solver.crawl(seed)
    # The seed was one page of grant; the walk's second page is refused, and the
    # host never saw a request for it.
    assert raised.value.kind == "page"
    assert router.count() == 1



def test_on_page_records_success_before_a_repeated_body_halts(subscribed_cfg):
    seed = "https://media.test/gallery?page=1"
    pages = {
        seed: listing(["?page=2", "?page=3"]),
        "https://media.test/gallery?page=2": listing(["?page=2", "?page=3"]),
    }
    fetch = Recorder(pages)
    recorded = []
    walked = PaginationSolver(targets=subscribed_cfg, fetch=fetch).crawl(
        seed, pages[seed], on_page=lambda url, _html: recorded.append(url))
    assert recorded == [seed, "https://media.test/gallery?page=2"]
    assert [url for url, _ in walked] == [seed]
