"""Hotlink posture: the Referer a CDN needs, and the Origin that goes with it.

These are ports of ``hotlinkHeadersFor`` in ``lib/header-engine.js``, so the
tests are written against what the extension was built to survive: a media URL
that plays in the player and 403s at a bare fetch. What each test discriminates:

* same-origin media sends no ``Origin``, cross-origin media does — a test that
  only checked "Referer is present" passes either way and misses the CDN that
  checks the second header;
* the page-scoped referer wins over the bare origin, which is the stricter of
  the two common guards;
* the privacy setting turns **both** headers off, not just one;
* an unparsable page URL sends nothing, rather than a header made of garbage.
"""

from __future__ import annotations

import dataclasses

import pytest

from scraper.output import AcquisitionItem
from scraper.posture.referer_posture import (
    hotlink_headers,
    merge_headers,
    page_referer,
    with_posture,
)

PAGE = "https://site.example/watch/episode-4?autoplay=1"
ROOT = "https://site.example/"
SAME_ORIGIN = "https://site.example/media/a.mp4"
CDN = "https://cdn.other.example/media/a.mp4"


def names(headers: tuple[tuple[str, str], ...]) -> dict[str, str]:
    return {key.lower(): value for key, value in headers}


# -- the two forms ----------------------------------------------------------


def test_cross_origin_media_carries_origin_and_a_page_scoped_referer():
    headers = names(hotlink_headers(PAGE, CDN))
    assert headers == {"referer": "https://site.example/watch/episode-4", "origin": "https://site.example"}


def test_same_origin_media_does_not_send_origin():
    """The comparison only happens across origins; elsewhere Origin is noise.

    A lane that always sent it would look identical under a test that only
    asserted on Referer, and would fail at the host that checks both.
    """
    headers = names(hotlink_headers(PAGE, SAME_ORIGIN))
    assert headers == {"referer": "https://site.example/watch/episode-4"}


def test_a_root_page_sends_the_bare_origin_with_its_trailing_slash():
    """``origin + "/"``, exactly as the extension sends it.

    A guard that string-compares referers does not forgive the missing slash, so
    the shape is the contract, not just the origin.
    """
    assert page_referer(ROOT) == "https://site.example/"
    assert names(hotlink_headers(ROOT, SAME_ORIGIN)) == {"referer": "https://site.example/"}


def test_the_query_string_is_not_part_of_the_referer():
    """The path is what a hotlink guard compares; the query is ours, not evidence."""
    assert page_referer(PAGE).endswith("/watch/episode-4")
    assert "autoplay" not in page_referer(PAGE)


# -- the switch and the failure modes ---------------------------------------


def test_the_privacy_setting_turns_both_headers_off():
    """One switch, both headers: they identify the page you came from."""
    assert hotlink_headers(PAGE, CDN, enabled=False) == ()


@pytest.mark.parametrize("page_url", ["", None, "not-a-url", "javascript:alert(1)", "ftp:/x"])
def test_an_unusable_page_url_sends_nothing_rather_than_a_malformed_header(page_url):
    assert hotlink_headers(page_url, CDN) == ()
    assert page_referer(page_url or "") is None


def test_a_media_url_we_cannot_parse_still_gets_a_referer():
    """The page is what the guard reads; a broken media URL is not a reason to drop it."""
    assert names(hotlink_headers(PAGE, "^^^"))["referer"] == "https://site.example/watch/episode-4"


# -- merging: the specific wins over the generic ----------------------------


def test_a_referer_the_session_chose_is_not_overwritten_by_posture():
    merged = merge_headers(
        [("referer", "https://site.example/special"), ("Cookie", "sid=1")],
        hotlink_headers(PAGE, CDN),
    )
    got = names(merged)
    assert got["referer"] == "https://site.example/special"
    assert got["cookie"] == "sid=1"
    # Origin was never set by the session, so posture still supplies it.
    assert got["origin"] == "https://site.example"


def test_with_posture_fills_the_item_it_is_given():
    item = AcquisitionItem(url=CDN, referer=PAGE)
    filled = with_posture(item)
    assert names(filled.headers) == {
        "referer": "https://site.example/watch/episode-4",
        "origin": "https://site.example",
    }
    assert filled.url == CDN and filled.referer == PAGE


def test_with_posture_is_a_no_op_when_there_is_nothing_to_add():
    """Not a rewrite: the same object comes back, so a caller can tell nothing changed."""
    item = AcquisitionItem(url=CDN)
    assert with_posture(item) is item


def test_with_posture_keeps_every_other_field_of_the_item():
    item = AcquisitionItem(url=CDN, referer=PAGE, title="clip", duration=12.5, session="site.example")
    filled = with_posture(item)
    assert dataclasses.replace(filled, headers=()) == dataclasses.replace(item, headers=())
