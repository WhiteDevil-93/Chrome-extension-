"""RT-CENCSNIFF: the manifest says "encrypted" at line N; the bytes only say it late.

Measured 2026-12-16: **10 live rows** carry

    engine-missing: manifest is not plaintext TS: a CENC engine is needed for its keys

and every one of them had fetched its entire segment ladder first and then thrown
it away (`shutil.rmtree(segment_dir)` before the check). The sentence was also
wrong in both directions: an AES-128 HLS is not CENC and needs a key fetch rather
than mp4decrypt, and a **keyless** fMP4 ladder needs no engine at all — ffmpeg
remuxes it, and the old `_is_mpegts` gate refused it by container alone.

So the marker is read from the playlist (`EXT-X-KEY` / `EXT-X-SESSION-KEY`,
METHOD and KEYFORMAT kept, `METHOD=NONE` skipped), the error names the host and the
marker, and nothing is fetched. A keyless non-TS ladder gets the container
sentence instead.
"""

from __future__ import annotations

from pathlib import Path

from hub.lanes.lane3_widepipe import _is_mpegts, _is_mp4
from hub.lanes.widepipe_segments import cenc_requirement, parse_hls, parse_manifest

PLAIN = """#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:6,
seg1.ts
#EXTINF:6,
seg2.ts
#EXT-X-ENDLIST
"""

AES = """#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key.bin"
#EXTINF:6,
seg1.ts
"""

CENC = """#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6,
seg1.ts
"""

MASTER = """#EXTM3U
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720
video.m3u8
"""


def test_control_a_plain_playlist_declares_nothing(monkeypatch, tmp_path):
    """Control first: no key line, so no requirement and nothing to report."""
    parsed = parse_hls(PLAIN, "https://cdn.test/v.m3u8")
    assert parsed.encrypted == ()
    assert cenc_requirement(parsed, "https://cdn.test/v.m3u8") is None


def test_an_aes_key_line_is_seen_for_what_it_is():
    parsed = parse_hls(AES, "https://cdn.test/v.m3u8")
    assert parsed.encrypted == ("AES-128",), parsed.encrypted


def test_the_requirement_names_the_host_and_the_method():
    parsed = parse_hls(AES, "https://ip123.host.test:8443/v.m3u8")
    error = cenc_requirement(parsed, "https://ip123.host.test:8443/v.m3u8")
    assert error is not None
    assert error.error == "engine-missing"
    assert "AES-128" in error.code and "ip123.host.test" in error.code, error.code
    # The port and the query are not the story; the host is.
    assert ":8443" not in error.code, error.code
    assert "nothing fetched" in error.code, error.code


def test_a_key_format_is_kept_because_it_decides_the_remedy():
    parsed = parse_hls(CENC, "https://cdn.test/v.m3u8")
    assert parsed.encrypted == ("SAMPLE-AES/com.apple.streamingkeydelivery",)


def test_method_none_before_any_key_is_clear():
    text = """#EXTM3U
#EXT-X-KEY:METHOD=NONE
#EXTINF:6,
seg1.ts
"""
    assert parse_hls(text, "https://cdn.test/v.m3u8").encrypted == ()


def test_a_cleared_key_leaves_a_mixed_ladder_encrypted():
    """`METHOD=NONE` clears what follows, not what came before: a ladder that had
    a key on any segment is still not joinable without one."""
    text = """#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key.bin"
#EXTINF:6,
seg1.ts
#EXT-X-KEY:METHOD=NONE
#EXTINF:6,
seg2.ts
"""
    assert parse_hls(text, "https://cdn.test/v.m3u8").encrypted == ("AES-128",)


def test_the_same_key_twice_is_one_marker():
    text = """#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key.bin"
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key.bin"
#EXTINF:6,
seg1.ts
"""
    assert parse_hls(text, "https://cdn.test/v.m3u8").encrypted == ("AES-128",)


def test_a_master_carries_its_session_key():
    """The marker can live above the variant, before any playlist is fetched."""
    parsed = parse_manifest(MASTER, "https://cdn.test/master.m3u8")
    assert parsed.kind == "hls-master"
    assert parsed.encrypted and "SAMPLE-AES" in parsed.encrypted[0], parsed.encrypted
    assert cenc_requirement(parsed, "https://cdn.test/master.m3u8") is not None


def test_a_keyless_fmp4_ladder_is_mp4_not_ts(tmp_path):
    for magic in (b"ftyp", b"moof", b"styp"):
        path = tmp_path / f"{magic.decode()}.bin"
        path.write_bytes(b"\x00\x00\x00\x18" + magic + b"\x00" * 300)
        assert _is_mp4(path), magic
        assert not _is_mpegts(path), magic


def test_the_ts_check_is_unchanged(tmp_path):
    path = tmp_path / "seg.ts"
    path.write_bytes((b"\x47" + b"\x00" * 187) * 3)
    assert _is_mpegts(path)
    assert not _is_mp4(path)


def test_a_short_or_missing_file_is_neither(tmp_path):
    short = tmp_path / "short.bin"
    short.write_bytes(b"ftyp")
    assert not _is_mp4(short)
    assert not _is_mpegts(short)
    assert not _is_mp4(tmp_path / "gone.bin")
