"""The deep harvest: the state blob is the resurrection the DOM sweeps miss.

Discrimination: the media URL sits seven levels inside ``__NEXT_DATA__`` with
its title in a sibling key — ``DomDig`` on the same document confesses nothing,
the spelunker returns the URL **and** the title, which is the difference
between naming a file after its content and after its CDN path.
"""

from __future__ import annotations

import json

from scraper.detectors import DomDig, StateSpelunker
from scraper.testing import make_targets

NESTED = {
    "props": {
        "pageProps": {
            "player": {
                "tabs": [
                    {"quality": "high", "stream": {"variants": [
                        {"file": "http://127.0.0.1/cdn/deep/master.m3u8", "label": "1080p"}
                    ]}}
                ]
            },
            "library": {"items": [
                {"title": "Deep Cut", "assets": [{"src": "http://127.0.0.1/cdn/deep/clip.mp4"}]},
                {"assets": [{"src": "http://127.0.0.1/cdn/nameless.mp4"}]},
            ]},
        }
    }
}

HTML = (
    "<html><body><div id='root'></div>"
    '<script id="__NEXT_DATA__" type="application/json">'
    + json.dumps(NESTED)
    + "</script></body></html>"
)

INITIAL = (
    "<html><script>window.__INITIAL_STATE__ = "
    + json.dumps({"media": {"clip": {"url": "http://127.0.0.1/state/one.mp4"}}})
    + ";</script></html>"
)


def test_the_dom_sweep_is_blind_to_the_state_blob():
    assert DomDig(targets=make_targets()).dig(HTML, "http://127.0.0.1/watch/7") == []


def test_the_deep_url_survives_the_walk_with_its_title():
    findings = StateSpelunker(targets=make_targets()).spelunk(HTML, "http://127.0.0.1/watch/7")
    by_url = {f.url: f for f in findings}
    assert by_url["http://127.0.0.1/cdn/deep/clip.mp4"].title == "Deep Cut"
    assert by_url["http://127.0.0.1/cdn/deep/clip.mp4"].kind == "video"
    assert by_url["http://127.0.0.1/cdn/nameless.mp4"].title is None


def test_a_manifest_in_the_state_is_a_manifest():
    findings = StateSpelunker(targets=make_targets()).spelunk(HTML, "http://127.0.0.1/watch/7")
    by_url = {f.url: f for f in findings}
    assert by_url["http://127.0.0.1/cdn/deep/master.m3u8"].kind == "playlist"


def test_initial_state_is_read_too():
    findings = StateSpelunker(targets=make_targets()).spelunk(INITIAL, "http://127.0.0.1/a")
    assert [f.url for f in findings] == ["http://127.0.0.1/state/one.mp4"]


def test_malformed_state_is_named_not_guessed():
    broken = '<script id="__NEXT_DATA__" type="application/json">{"props": {"x": '
    findings = StateSpelunker(targets=make_targets()).spelunk(broken, "http://127.0.0.1/a")
    assert findings == []


def test_two_blobs_in_one_page_do_not_bleed_into_each_other():
    two = (
        "<html>"
        + "<script>window.__INITIAL_STATE__ = "
        + json.dumps({"a": "http://127.0.0.1/one.mp4"})
        + ";</script>"
        + "<script>window.__NUXT__ = "
        + json.dumps({"b": "http://127.0.0.1/two.mp3"})
        + ";</script></html>"
    )
    findings = StateSpelunker(targets=make_targets()).spelunk(two, "http://127.0.0.1/a")
    assert {f.url for f in findings} == {
        "http://127.0.0.1/one.mp4",
        "http://127.0.0.1/two.mp3",
    }
