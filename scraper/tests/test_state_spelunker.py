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

# Nuxt 3 assigns an empty __NUXT__ then populates __NUXT__.config with a JS object
# whose keys are bare (not JSON). The raw shape defeats json.loads and the empty
# twin used to shadow the populated sibling; both must be survived so the media —
# with its slashes escaped as \u002F inside the string value — is read with its title.
NUXT_CONFIG = (
    "<html><script>window.__NUXT__={};"
    'window.__NUXT__.config={public:{player:{title:"Nuxt Cut",'
    'hls:"http:\\u002F\\u002F127.0.0.1\\u002Fcdn\\u002Fnuxt\\u002Fclip.mp4"}}};'
    "</script></html>"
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


def test_a_nuxt_config_blob_is_read_with_escaped_slashes_decoded():
    # Premise: the raw text carries no clean URL (every slash is \u002F) and the
    # keys are bare, so a plain json.loads over __NUXT__={}'s first match sees nothing.
    assert "http://127.0.0.1/cdn/nuxt/clip.mp4" not in NUXT_CONFIG
    findings = StateSpelunker(targets=make_targets()).spelunk(NUXT_CONFIG, "http://127.0.0.1/a")
    by_url = {f.url: f for f in findings}
    assert "http://127.0.0.1/cdn/nuxt/clip.mp4" in by_url
    assert by_url["http://127.0.0.1/cdn/nuxt/clip.mp4"].title == "Nuxt Cut"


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


def test_a_single_quoted_state_blob_is_read_too():
    # JS literals use single quotes; the colon inside 'a:b' used to be taken for a
    # key separator, so every one of these blobs died in json.loads.
    html = (
        "<html><body><script>window.__NUXT__={name: 'a:b', "
        "url: 'https://cdn.test/x.m3u8'};</script></body></html>"
    )
    findings = StateSpelunker(targets=make_targets()).spelunk(html, "http://127.0.0.1/watch/9")
    assert any("https://cdn.test/x.m3u8" == f.url for f in findings)



def test_relative_state_urls_resolve_against_the_page():
    findings = StateSpelunker(targets=make_targets()).spelunk(
        '<script id="__NEXT_DATA__">{"media":"/real.mp4"}</script>',
        "http://127.0.0.1/watch/9",
    )
    assert [finding.url for finding in findings] == ["http://127.0.0.1/real.mp4"]


def test_single_quoted_brace_does_not_end_the_state_object():
    html = "<script>window.__NUXT__={text:'}',media:'/real.mp4'};</script>"
    findings = StateSpelunker(targets=make_targets()).spelunk(
        html, "http://127.0.0.1/watch/9")
    assert [finding.url for finding in findings] == ["http://127.0.0.1/real.mp4"]
