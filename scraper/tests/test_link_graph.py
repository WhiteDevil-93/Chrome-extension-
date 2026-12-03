"""Expanding a host's own links: pruned three ways, and resumable.

A gallery links its clips, each clip links two more galleries. The three prunes
are the whole discipline — cross-domain (not this site's evidence), off the
allowlist (same domain family is not the same as listed), and depth (the cap
that keeps an afternoon from turning into a terabyte). Each one is proven by the
fetcher's own log: a prune that still sent a request is not a prune.

Most of these drive an in-memory fetcher, so the discrimination is exact rather
than timing-shaped; the live-server case is the resume test, where the point is
that a second crawl over the same state file asks the host for nothing.
"""

from __future__ import annotations

import pytest
from _servers import Response, Router, serve

from scraper.core.logbook import Logbook
from scraper.core.state import State
from scraper.core.targets import TargetDenied
from scraper.digging._fetch import PageResponse
from scraper.digging.link_graph import LinkGraph, extract_links
from scraper.testing import DEV_OPTIN, make_targets

GALLERY = "https://media.test"


class Recorder:
    """An injected fetch: serves a dict of documents and records every URL asked."""

    def __init__(self, documents: dict[str, str]) -> None:
        self.documents = documents
        self.urls: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        self.urls.append(url)
        body = self.documents.get(url)
        if body is None:
            return PageResponse(status=404)
        return PageResponse(status=200, body=body.encode(), content_type="text/html")


def gallery(links: list[str]) -> str:
    return "<html><body>" + "".join(f'<a href="{href}">x</a>' for href in links) + "</body></html>"


def test_depth_capped_expansion_reads_the_capped_page_but_not_past_it(subscribed_cfg) -> None:
    seed = f"{GALLERY}/g"
    docs = {
        seed: gallery(["/g/page2", "https://elsewhere.example/clip"]),
        f"{GALLERY}/g/page2": gallery(["/clip/1"]),
        f"{GALLERY}/clip/1": gallery(["/clip/2"]),
        f"{GALLERY}/clip/2": gallery(["/clip/3"]),
    }
    fetch = Recorder(docs)

    edges = LinkGraph(targets=subscribed_cfg, fetch=fetch, max_depth=2).frontier(seed, docs[seed])

    assert [(edge.url, edge.depth) for edge in edges] == [
        (f"{GALLERY}/g/page2", 1),
        (f"{GALLERY}/clip/1", 2),
    ]
    # clip/1 sits at the cap and was never read, so clip/2 was never seen.
    assert f"{GALLERY}/clip/2" not in fetch.urls


def test_a_cross_domain_link_is_pruned_and_named_not_followed(subscribed_cfg) -> None:
    seed = f"{GALLERY}/g"
    docs = {seed: gallery(["/clip/1", "https://youtube.example/watch?v=1"])}
    fetch = Recorder(docs)
    logbook = Logbook()

    edges = LinkGraph(targets=subscribed_cfg, fetch=fetch, logbook=logbook).frontier(
        seed, docs[seed]
    )

    assert [edge.url for edge in edges] == [f"{GALLERY}/clip/1"]
    pruned = [e for e in logbook.tail(20) if e["kind"] == "link-pruned"]
    # The logged URL has lost its query: the logbook's redaction contract applies
    # to a pruned link exactly as much as to a fetched one.
    assert [e["url"] for e in pruned] == ["https://youtube.example/watch"]
    assert "v=1" not in str(pruned[0])
    assert pruned[0]["reason"] == "cross-domain"
    assert "https://youtube.example/watch?v=1" not in fetch.urls


def test_same_domain_family_but_unlisted_is_skipped_without_a_request(monkeypatch) -> None:
    """The hole this closes: registrable-domain equality is wider than the list.

    ``a.b.test`` and ``c.b.test`` share the registrable domain ``b.test``, so
    domain pruning waves them through — but only one of them is on the
    operator's list, and reading the other is a request nobody authorised.
    """
    monkeypatch.setenv(DEV_OPTIN, "1")
    targets = make_targets(dev_hosts=("a.b.test",))
    seed = "https://a.b.test/g"
    docs = {seed: gallery(["/clip/1", "https://c.b.test/clip/2"])}
    fetch = Recorder(docs)
    logbook = Logbook()

    edges = LinkGraph(targets=targets, fetch=fetch, logbook=logbook).frontier(seed, docs[seed])

    assert [edge.url for edge in edges] == ["https://a.b.test/clip/1"]
    assert "https://c.b.test/clip/2" not in fetch.urls
    skipped = [e for e in logbook.tail(20) if e["kind"] == "link-skipped"]
    assert skipped[0]["reason"] == "not-in-allowlist"
    assert skipped[0]["url"] == "https://c.b.test/clip/2"


def test_a_link_cycle_is_visited_once(subscribed_cfg) -> None:
    docs = {
        f"{GALLERY}/a": gallery(["/b"]),
        f"{GALLERY}/b": gallery(["/a", "/c"]),
        f"{GALLERY}/c": gallery(["/a"]),
    }
    fetch = Recorder(docs)

    edges = LinkGraph(targets=subscribed_cfg, fetch=fetch, max_depth=5).frontier(
        f"{GALLERY}/a", docs[f"{GALLERY}/a"]
    )

    assert len(edges) == 2
    assert fetch.urls == [f"{GALLERY}/b", f"{GALLERY}/c"]


def test_the_page_cap_bounds_the_frontier_not_just_the_reading(subscribed_cfg) -> None:
    seed = f"{GALLERY}/g"
    docs = {seed: gallery([f"/clip/{n}" for n in range(50)])}
    fetch = Recorder(dict.fromkeys(docs))

    edges = LinkGraph(targets=subscribed_cfg, fetch=fetch, max_pages=5).frontier(seed, docs[seed])

    assert len(edges) == 5


def test_a_denied_seed_refuses_before_anything_is_read(targets_cfg) -> None:
    fetch = Recorder({})
    with pytest.raises(TargetDenied):
        LinkGraph(targets=targets_cfg, fetch=fetch).frontier(
            "https://elsewhere.example/g", "<html/>"
        )
    assert fetch.urls == []


def test_a_resumed_crawl_asks_the_host_for_nothing_it_already_read(tmp_path,
                                                                    targets_cfg) -> None:
    router = Router(
        routes={
            "/g": Response(200, gallery(["/clip/1", "/clip/2"]).encode()),
            "/clip/1": Response(200, b"<html></html>"),
            "/clip/2": Response(200, gallery(["/clip/3"]).encode()),
            "/clip/3": Response(200, b"<html></html>"),
        }
    )
    path = tmp_path / "state.sqlite3"
    with serve(router) as server:
        seed = server.url_for("/g")
        with State(path) as state:
            first = LinkGraph(targets=targets_cfg).frontier(seed, state=state)
        after_first = router.count()
        assert len(first) == 3
        # Settled pages left the queue; the one page the depth cap stopped us
        # reading is still in it, for whoever crawls next.
        with State(path) as state:
            assert state.counts() == {"frontier": 1, "visited": 3}
            assert state.is_visited(server.url_for("/clip/1"))
            assert not state.is_visited(server.url_for("/clip/3"))
            second = LinkGraph(targets=targets_cfg).frontier(seed, state=state)

    assert second == []
    assert router.count() == after_first


def test_a_seed_the_caller_holds_is_not_skipped_as_already_settled(
    subscribed_cfg, tmp_path
) -> None:
    """The hole this closes: a resumed crawl stranded the links of its own seed.

    ``frontier`` can be handed a body the caller already read *and* a state file
    that says this seed was settled a moment ago — which is exactly the pair a
    resumed run arrives with. "Do not read it again" is a rule about requests,
    and the body in hand spent none, so the walk still starts from it.
    """
    seed = f"{GALLERY}/g"
    docs = {seed: gallery(["/clip/1"]), f"{GALLERY}/clip/1": gallery(["/clip/2"])}
    fetch = Recorder(docs)

    with State(tmp_path / "state.sqlite3") as state:
        state.mark_visited(seed, "run")
        edges = LinkGraph(targets=subscribed_cfg, fetch=fetch).frontier(seed, docs[seed], state)

    assert [(edge.url, edge.depth) for edge in edges] == [
        (f"{GALLERY}/clip/1", 1),
        (f"{GALLERY}/clip/2", 2),
    ]
    # the held seed cost no request, and the page at the cap is named, not read.
    assert fetch.urls == [f"{GALLERY}/clip/1"]


def test_extract_links_absolutizes_and_drops_fragments() -> None:
    found = extract_links(
        gallery(
            [
                "/a",
                "b",
                "https://cdn.example/c#frag",
                "#top",
                "javascript:void(0)",
                "mailto:a@b",
                "blob:https://media.test/x",
            ]
        ),
        f"{GALLERY}/dir/page",
    )
    assert found == [
        "https://media.test/a",
        "https://media.test/dir/b",
        "https://cdn.example/c",
    ]
