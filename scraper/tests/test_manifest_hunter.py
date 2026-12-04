"""Manifest hunting: the concatenated URL is the whole point.

Discrimination: a master playlist written as two adjacent literals
(``"https://cdn.test/" + "hls/master.m3u8"``-in-pieces) matches no URL regex
over the raw text — and the hunter still returns the one true URL. A variable
in the middle is left alone: the hunter rejoins literals, it never invents.
"""

from __future__ import annotations

import re

from scraper.detectors import ManifestHunter
from scraper.testing import make_targets

DIRECT = """
<script>
  var master = "https://cdn.test/hls/master.m3u8";
  var dash = '/dash/alter.mpd';
</script>
"""

SPLIT = """
<script>
  var master = "https://cdn." + "media" + "" + ".test/hls/" + "master.m3u8";
</script>
"""

VARIABLE_IN_THE_MIDDLE = """
<script>
  var master = "https://cdn.test/" + tenantSlug + "/master.m3u8";
</script>
"""

# A framework that serializes its player config as JSON escapes the slashes inside
# a URL, so the manifest is present in the raw text but only as an escaped fragment:
# scanning it naively absolutizes a \u002F-laced path against the page origin (wrong
# host). Decoding \uXXXX first reassembles the real URL on its own CDN host.
ESCAPED = r"""
<script>
  window.__NUXT__.config={public:{hls:"https:\u002F\u002Fcdn.test\u002Fvideos\u002Fshow_1.mp4\u002Fmaster.m3u8"}};
</script>
"""

_NAIVE = re.compile(r"""https?://\S+\.m3u8""")


def test_direct_manifests_are_found_and_resolved():
    findings = ManifestHunter(targets=make_targets()).hunt(DIRECT, "http://127.0.0.1/watch/9")
    urls = {f.url for f in findings}
    assert "https://cdn.test/hls/master.m3u8" in urls
    assert "http://127.0.0.1/dash/alter.mpd" in urls


def test_the_naive_regex_misses_the_split_url_the_hunter_gets_it():
    assert _NAIVE.search(SPLIT) is None  # the discrimination premise, pinned
    findings = ManifestHunter(targets=make_targets()).hunt(SPLIT, "http://127.0.0.1/watch/9")
    assert [f.url for f in findings] == ["https://cdn.media.test/hls/master.m3u8"]
    assert findings[0].technique == "manifest_hunter"


def test_a_variable_in_the_middle_is_never_invented_away():
    findings = ManifestHunter(targets=make_targets()).hunt(
        VARIABLE_IN_THE_MIDDLE, "http://127.0.0.1/watch/9"
    )
    assert all("cdn.test" not in f.url for f in findings)


def test_an_escaped_manifest_decodes_to_its_real_host():
    # The premise: the naive view of the raw text has no clean URL on cdn.test —
    # every slash is \u002F, so it would be glued onto the page origin instead.
    assert "https://cdn.test" not in ESCAPED
    findings = ManifestHunter(targets=make_targets()).hunt(ESCAPED, "http://127.0.0.1/watch/9")
    urls = {f.url for f in findings}
    # Decoding turns the escaped blob into one real manifest on its own CDN host.
    assert "https://cdn.test/videos/show_1.mp4/master.m3u8" in urls
    # And no \u002F-laced noise survives onto the page origin as a fake candidate.
    assert all("\\" not in u for u in urls)


def test_a_u005c_in_a_query_is_kept_not_dropped():
    # \u005c decodes to a literal backslash, which the old whole-candidate filter
    # then threw away. It is a legal-ish separator, not noise.
    blob = '<script>var cfg = {"src": "https://cdn.test/a/b.m3u8\u005c?token=1"};</script>'
    findings = ManifestHunter(targets=make_targets()).hunt(blob, "http://127.0.0.1/watch/9")
    assert any("cdn.test/a/b.m3u8" in f.url for f in findings)
