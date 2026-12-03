"""The cheap oracles: what a site publishes about itself, and what the archive kept.

Three things the tests insist on. A URL an oracle names is only returned if the
operator's list covers it — an oracle is a manifest somebody else wrote, and the
one host nobody listed is exactly the leak. An index is followed exactly one
level, so an index that names itself is read twice and stops rather than
descended forever. And the archive is a third party: with ``web.archive.org`` off
the list the lane refuses and sends nothing, because routing around the boundary
to be helpful is how a dig ends up on a host nobody approved.
"""

from __future__ import annotations

import json

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import BudgetExhausted, Governor, Policy
from scraper.core.logbook import Logbook
from scraper.core.targets import TargetDenied
from scraper.digging._fetch import PageResponse
from scraper.digging.sitemap_and_archive import (
    ORACLE_RSS,
    ORACLE_SITEMAP,
    ORACLE_WAYBACK,
    SitemapAndArchive,
)
from scraper.testing import DEV_OPTIN, make_targets

GALLERY = "https://media.test"


class Recorder:
    """An injected fetch: canned documents per URL, plus the log of what was asked."""

    def __init__(self, documents: dict[str, str], fallback: str | None = None) -> None:
        self.documents = documents
        self.fallback = fallback
        self.urls: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        self.urls.append(url)
        body = self.documents.get(url, self.fallback)
        if body is None:
            return PageResponse(status=404)
        return PageResponse(status=200, body=body.encode())


def sitemap_body(urls: list[str]) -> str:
    entries = "".join(
        f"<url><loc>{url}</loc><lastmod>2026-11-02</lastmod></url>" for url in urls
    )
    return f'<?xml version="1.0"?><urlset xmlns="x">{entries}</urlset>'


def index_body(children: list[str]) -> str:
    entries = "".join(f"<sitemap><loc>{child}</loc></sitemap>" for child in children)
    return f'<?xml version="1.0"?><sitemapindex xmlns="x">{entries}</sitemapindex>'


def test_a_flat_sitemap_is_read_and_its_off_list_urls_are_named_not_returned(
    subscribed_cfg,
) -> None:
    index = f"{GALLERY}/sitemap.xml"
    body = sitemap_body(
        [
            f"{GALLERY}/clip/1",
            "https://cdn.example/clip/2",
            f"{GALLERY}/clip/3",
        ]
    )
    fetch = Recorder({index: body})
    logbook = Logbook()

    hits = SitemapAndArchive(targets=subscribed_cfg, fetch=fetch, logbook=logbook).sitemap(index)

    assert [hit.url for hit in hits] == [f"{GALLERY}/clip/1", f"{GALLERY}/clip/3"]
    assert hits[0].oracle == ORACLE_SITEMAP
    assert hits[0].last_modified == "2026-11-02"
    skipped = [e for e in logbook.tail(20) if e["kind"] == "oracle-skipped"]
    # The logged URL lost its query the way every logged URL does.
    assert skipped[0]["url"] == "https://cdn.example/clip/2"
    assert skipped[0]["reason"] == "not-in-allowlist"


def test_an_index_is_descended_once_and_its_children_are_the_hits(subscribed_cfg) -> None:
    index = f"{GALLERY}/sitemap.xml"
    child = f"{GALLERY}/sitemap-clips.xml"
    fetch = Recorder(
        {
            index: index_body(["/sitemap-clips.xml"]),
            child: sitemap_body([f"{GALLERY}/clip/{n}" for n in range(3)]),
        }
    )

    hits = SitemapAndArchive(targets=subscribed_cfg, fetch=fetch).sitemap(index)

    assert [hit.url for hit in hits] == [f"{GALLERY}/clip/{n}" for n in range(3)]
    assert all(hit.depth == 1 for hit in hits)
    assert fetch.urls == [index, child]


def test_an_index_that_names_itself_is_read_twice_and_then_stops(subscribed_cfg) -> None:
    """A self-referencing index is a loop; the depth cap is what makes it finite."""
    index = f"{GALLERY}/sitemap.xml"
    deep = f"{GALLERY}/sitemap-deep.xml"
    fetch = Recorder({index: index_body(["/sitemap.xml", "/sitemap-deep.xml"])})

    hits = SitemapAndArchive(targets=subscribed_cfg, fetch=fetch).sitemap(index)

    # The index is read, then read again through its own name, and the second
    # time round its children are named rather than fetched: two reads of the
    # self-reference, one attempt at the child the cap had already covered.
    assert fetch.urls == [index, index, deep]
    assert [hit.url for hit in hits] == [index, deep]
    assert [hit.depth for hit in hits] == [2, 2]


def test_a_grandchild_index_is_named_not_chased(subscribed_cfg) -> None:
    index = f"{GALLERY}/sitemap.xml"
    child = f"{GALLERY}/sitemap-a.xml"
    grandchild = f"{GALLERY}/sitemap-b.xml"
    fetch = Recorder({index: index_body(["/sitemap-a.xml"]), child: index_body(["/sitemap-b.xml"])})

    hits = SitemapAndArchive(targets=subscribed_cfg, fetch=fetch).sitemap(index)

    # The child index was read (it is one level down); what it names is reported
    # rather than requested, so nothing below it is ever asked for.
    assert [hit.url for hit in hits] == [grandchild]
    assert hits[0].depth == 2
    assert fetch.urls == [index, child]


def test_discovery_follows_the_sitemap_line_robots_declared(subscribed_cfg) -> None:
    """The site's real index is usually not ``/sitemap.xml``; robots.txt says where."""
    router = Router(
        routes={
            "/robots.txt": Response(
                200,
                b"User-agent: *\nDisallow:\nSitemap: /sitemap-secret.xml\n",
                {"Content-Type": "text/plain"},
            ),
            "/sitemap-secret.xml": Response(200, sitemap_body([f"{GALLERY}/clip/9"]).encode()),
        }
    )
    with serve(router) as server:
        hits = SitemapAndArchive(targets=subscribed_cfg).discover(server.url_for("/"))

    assert [hit.url for hit in hits] == [f"{GALLERY}/clip/9"]
    asked = [path for _method, path in router.hits]
    # Rules first, then the index robots pointed at, then the conventional path
    # anyway: a site can publish either and the dig reads both.
    assert asked == ["/robots.txt", "/sitemap-secret.xml", "/sitemap.xml"]


def test_an_rss_item_and_an_atom_entry_are_both_indexes_of_pages(subscribed_cfg) -> None:
    rss = f"{GALLERY}/rss"
    atom = f"{GALLERY}/atom"
    fetch = Recorder(
        {
            rss: (
                "<rss><channel><item><link>/clip/1</link>"
                "<guid>https://cdn.example/clip/1</guid></item></channel></rss>"
            ),
            atom: '<feed><entry><link href="/clip/2"/></entry></feed>',
        }
    )

    from_feed = SitemapAndArchive(targets=subscribed_cfg, fetch=fetch).feed(rss)
    from_atom = SitemapAndArchive(targets=subscribed_cfg, fetch=fetch).feed(atom)

    assert [hit.url for hit in from_feed] == [f"{GALLERY}/clip/1"]
    assert from_feed[0].oracle == ORACLE_RSS
    # The guid is a different host and gets the same treatment as any other name.
    assert "https://cdn.example/clip/1" not in [hit.url for hit in from_feed]
    assert [hit.url for hit in from_atom] == [f"{GALLERY}/clip/2"]


def cdx(rows: list[list[str]]) -> str:
    return json.dumps([["timestamp", "original"], *rows])


def test_the_archive_answers_for_the_host_it_was_asked_about(monkeypatch) -> None:
    monkeypatch.setenv(DEV_OPTIN, "1")
    targets = make_targets(dev_hosts=("media.test", "www.media.test", "web.archive.org"))
    endpoint = "https://web.archive.org/cdx/search/cdx"
    answer = cdx(
        [
            ["20260101120000", f"{GALLERY}/clip/1"],
            ["20260102120000", "https://stranger.example/clip/2"],
            ["20260103120000", "https://www.media.test/clip/3"],
        ]
    )
    fetch = Recorder({}, fallback=answer)
    logbook = Logbook()

    hits = SitemapAndArchive(targets=targets, fetch=fetch, logbook=logbook).wayback(
        f"{GALLERY}/gallery"
    )

    assert fetch.urls and fetch.urls[0].startswith(endpoint)
    assert [hit.url for hit in hits] == [
        f"{GALLERY}/clip/1",
        "https://www.media.test/clip/3",
    ]
    assert hits[0].oracle == ORACLE_WAYBACK
    assert hits[0].last_modified == "20260101120000"
    foreign = [e for e in logbook.tail(20) if e["kind"] == "oracle-skipped"]
    assert foreign[0]["reason"] == "foreign-host"


def test_an_archive_that_is_not_on_the_list_is_refused_and_asks_nothing(subscribed_cfg) -> None:
    """web.archive.org is a third party; the list does not mention it."""
    fetch = Recorder({})

    with pytest.raises(TargetDenied):
        SitemapAndArchive(targets=subscribed_cfg, fetch=fetch).wayback(f"{GALLERY}/gallery")

    assert fetch.urls == []


def test_an_unparsable_archive_answer_is_an_empty_answer_not_a_crash(monkeypatch) -> None:
    monkeypatch.setenv(DEV_OPTIN, "1")
    targets = make_targets(dev_hosts=("media.test", "www.test", "web.archive.org"))
    fetch = Recorder({}, fallback="not json at all")

    hits = SitemapAndArchive(targets=targets, fetch=fetch).wayback(f"{GALLERY}/gallery")

    assert hits == []


def test_the_governor_cannot_be_bypassed_by_an_index(subscribed_cfg) -> None:
    """The index and every child it names are pages, and pages are metered."""
    index = f"{GALLERY}/sitemap.xml"
    fetch = Recorder(
        {
            index: index_body(["/a.xml", "/b.xml"]),
            f"{GALLERY}/a.xml": sitemap_body([f"{GALLERY}/clip/1"]),
            f"{GALLERY}/b.xml": sitemap_body([f"{GALLERY}/clip/2"]),
        }
    )

    with pytest.raises(BudgetExhausted):
        SitemapAndArchive(
            targets=subscribed_cfg, fetch=fetch, governor=Governor(Policy(pages_per_min=2))
        ).sitemap(index)

    assert fetch.urls == [index, f"{GALLERY}/a.xml"]
