"""Player configs: the file list lives in a JS literal, not in any tag.

Discrimination: the same two URLs, once as markup and once inside a
``jwplayer().setup({...})`` literal — the DOM sweep finds only the markup,
the player lane finds the literal.
"""

from __future__ import annotations

from scraper.detectors import DomDig, PlayerConfig
from scraper.detectors.base import KIND_VIDEO
from scraper.testing import make_targets

PAGE_WITH_ONLY_JS = """
<html><body><div id="v"></div>
<script>
jwplayer("v").setup({
  sources: [
    {file: "/media/clip.mp4"},
    {file: "https://cdn.test/hls/720.m3u8", label: "720p"}
  ],
  image: "/stills/one.jpg"
});
</script></body></html>
"""

VIDEOJS = """
<html><body>
<script>
videojs('player', { sources: [{ src: '/media/alt.mp4' }] });
</script></body></html>
"""

CLAPPR = """
<script>
var p = new Clappr.Player({sources: ["/clappr/one.mp4"], parentId: "#player"});
</script>
"""


def test_the_dom_sweep_misses_what_only_the_config_knows():
    assert DomDig(targets=make_targets()).dig(PAGE_WITH_ONLY_JS, "http://127.0.0.1/watch") == []


def test_jwplayer_sources_are_held_to_account():
    findings = PlayerConfig(targets=make_targets()).extract(
        PAGE_WITH_ONLY_JS, "http://127.0.0.1/watch"
    )
    urls = {f.url for f in findings}
    assert urls == {
        "http://127.0.0.1/media/clip.mp4",
        "https://cdn.test/hls/720.m3u8",
        "http://127.0.0.1/stills/one.jpg",
    }
    assert all(f.technique == "player_config" for f in findings)


def test_videojs_configuration_is_read():
    findings = PlayerConfig(targets=make_targets()).extract(VIDEOJS, "http://127.0.0.1/watch")
    assert [f.url for f in findings] == ["http://127.0.0.1/media/alt.mp4"]


def test_extensionless_stream_file_is_video():
    findings = PlayerConfig(targets=make_targets()).extract(
        '<script>jwplayer("v").setup({file:"/stream/x3mamnfjrwrz/80p"});</script>',
        "http://127.0.0.1/watch",
    )
    assert [(f.url, f.kind) for f in findings] == [
        ("http://127.0.0.1/stream/x3mamnfjrwrz/80p", KIND_VIDEO)
    ]


def test_clappr_sources_are_read():
    findings = PlayerConfig(targets=make_targets()).extract(CLAPPR, "http://127.0.0.1/watch")
    assert [f.url for f in findings] == ["http://127.0.0.1/clappr/one.mp4"]
