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
