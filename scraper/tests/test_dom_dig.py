"""DOM sweep: the lazy player is the whole point.

Discrimination: a URL living only in ``data-hlsurl`` must be found (a plain
``src``/anchor reader misses it), and every relative confession must resolve
against the page, not against wherever the code happens to run.
"""

from __future__ import annotations

import pytest

from scraper.detectors import DomDig
from scraper.detectors.base import KIND_IMAGE, KIND_MANIFEST, KIND_VIDEO
from scraper.testing import make_targets

OFF_ALLOWLIST = "https://elsewhere.example/player.html"

PAGE = """
<html><head>
<meta property="og:video" content="/social/promo">
</head><body>
<div class="player" data-hlsurl="/hls/master.m3u8" data-mp4="/alt/720.mp4"></div>
<video poster="/stills/card.jpg"><source src="/media/main.mp4"></video>
<img src="/tiny.gif" srcset="/big-1x.png 1x, /big-2x.png 2x">
<a href="/docs/readme.pdf">pdf</a>
<video poster="/stills/card.jpg"></video>
</body></html>
"""


def _urls(findings):
    return {finding.url for finding in findings}


def test_the_lazy_attributes_are_confessed_not_just_the_src_ones():
    findings = DomDig(targets=make_targets()).dig(PAGE, "http://127.0.0.1/watch/9")
    urls = _urls(findings)
    assert "http://127.0.0.1/hls/master.m3u8" in urls
    assert "http://127.0.0.1/alt/720.mp4" in urls
    assert "http://127.0.0.1/media/main.mp4" in urls
    assert "http://127.0.0.1/stills/card.jpg" in urls


def test_srcset_candidates_are_split_and_kept():
    findings = DomDig(targets=make_targets()).dig(PAGE, "http://127.0.0.1/watch/9")
    urls = _urls(findings)
    assert "http://127.0.0.1/big-1x.png" in urls
    assert "http://127.0.0.1/big-2x.png" in urls


def test_the_social_meta_tag_counts_even_without_an_extension():
    findings = DomDig(targets=make_targets()).dig(PAGE, "http://127.0.0.1/watch/9")
    social = [f for f in findings if f.url == "http://127.0.0.1/social/promo"]
    assert [f.kind for f in social] == [KIND_VIDEO]


def test_kinds_and_dedup():
    findings = DomDig(targets=make_targets()).dig(PAGE, "http://127.0.0.1/watch/9")
    kinds = {f.url: f.kind for f in findings}
    assert kinds["http://127.0.0.1/hls/master.m3u8"] == KIND_MANIFEST
    assert kinds["http://127.0.0.1/tiny.gif"] == KIND_IMAGE
    assert sum(1 for f in findings if f.url == "http://127.0.0.1/stills/card.jpg") == 1
    assert all("pdf" not in url for url in _urls(findings))


def test_extensionless_stream_endpoints_are_video():
    findings = DomDig(targets=make_targets()).dig(
        '<video><source src="/stream/x3mamnfjrwrz/80p"></video>',
        "http://127.0.0.1/watch",
    )
    assert [(f.url, f.kind) for f in findings] == [
        ("http://127.0.0.1/stream/x3mamnfjrwrz/80p", KIND_VIDEO)
    ]


def test_a_page_outside_the_allowlist_is_refused_before_parsing():
    with pytest.raises(Exception) as refused:
        DomDig(targets=make_targets()).dig(PAGE, OFF_ALLOWLIST)
    assert refused.value.__class__.__name__ == "TargetDenied"



def test_placeholder_src_does_not_hide_lazy_data_src():
    findings = DomDig(targets=make_targets()).dig(
        '<img src="placeholder" data-src="/real.mp4">',
        "http://127.0.0.1/watch",
    )
    assert [(finding.url, finding.kind) for finding in findings] == [
        ("http://127.0.0.1/real.mp4", "video")
    ]
