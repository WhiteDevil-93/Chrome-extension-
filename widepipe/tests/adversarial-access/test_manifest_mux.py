"""Manifest parsing, live-stream refusal, and container-safety regressions."""

from __future__ import annotations

import pytest
from widepipe.media_naming import container_is_playable, sniff_container
from widepipe.muxer import MuxError

from conftest import MPD
from widepipe import mux, parse_manifest


def test_mpd_exposes_pssh_and_a_declared_licence_endpoint(mock):
    manifest = parse_manifest(MPD, mock)
    assert manifest.kind == "dash"
    assert manifest.live is False
    assert manifest.pssh == ["AAAAAAAA"]
    assert manifest.resolved_licences() == [f"{mock}/licence"]
    assert len(manifest.resolved_media()) == 2
    assert "widevine" not in str(manifest.protection_schemes).lower() or manifest.protection_schemes


def test_hls_without_endlist_is_marked_live():
    playlist = "#EXTM3U\n#EXT-X-VERSION:3\n/segment/0.ts\n/segment/1.ts\n"
    assert parse_manifest(playlist, "http://127.0.0.1:1").live is True
    ended = playlist + "#EXT-X-ENDLIST\n"
    assert parse_manifest(ended, "http://127.0.0.1:1").live is False


def test_a_live_dynamic_manifest_aborts_the_run(session, targets, tmp_path, monkeypatch):
    import widepipe.pipeline as pipeline

    from widepipe import run
    original = pipeline.request

    def dynamic(method, url, headers=None, **kwargs):
        if url.endswith("/manifest.mpd"):
            return 200, {"Content-Type": "application/dash+xml"}, \
                b'<MPD type="dynamic"><Period><Laurl>/licence</Laurl></Period></MPD>'
        return original(method, url, headers=headers, **kwargs)

    monkeypatch.setattr(pipeline, "request", dynamic)
    result = run(session=session(), output_path=tmp_path / "out.bin", targets=targets)
    assert result.ok is False
    assert "unbounded stream" in result.reason


def _box(kind: bytes, payload: int = 0) -> bytes:
    """A box header that claims `payload` bytes of body, plus that body."""
    return (8 + payload).to_bytes(4, "big") + kind + bytes(payload)


def test_fragmented_mp4_without_init_is_refused_not_remuxed(tmp_path):
    fragment = _box(b"styp") + _box(b"moof", 16)
    assert sniff_container(fragment) == "mp4-fragment"
    with pytest.raises(MuxError, match="no tfhd/moov"):
        mux([fragment], tmp_path / "broken.ts")


def test_a_complete_mp4_is_playable_and_never_sent_to_a_remux(tmp_path):
    complete = _box(b"ftyp") + _box(b"moov", 16)
    assert sniff_container(complete) == "mp4"
    assert container_is_playable("mp4")
    out = mux([complete], tmp_path / "ok.mp4")
    assert out.read_bytes() == complete


def test_mpegts_sync_is_recognised():
    packets = bytearray(188 * 3)
    packets[0] = packets[188] = packets[376] = 0x47
    assert sniff_container(bytes(packets)) == "mpegts"


def test_empty_body_never_produces_an_output_file(session, targets, tmp_path, monkeypatch):
    import widepipe.pipeline as pipeline

    from widepipe import run
    original = pipeline.request

    def empty_segment(method, url, headers=None, **kwargs):
        if "/segment/" in url:
            return 200, {"Content-Type": "video/mp4"}, b""
        return original(method, url, headers=headers, **kwargs)

    monkeypatch.setattr(pipeline, "request", empty_segment)
    result = run(session=session(), output_path=tmp_path / "out.bin", targets=targets)
    assert result.ok is False
    assert "empty media body" in result.reason
    assert not (tmp_path / "out.bin").exists()
