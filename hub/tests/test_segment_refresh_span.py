"""RT-SEGMENT: a refreshed manifest must not resume onto the wrong bytes.

`_download_one` resumes by putting the bytes already on disk in FRONT of the new
Range. That is only true while the span itself is the span those bytes came from.
The one place a segment's span can change mid-loop is the give-up refresh in
`_download_track`: a fresh manifest can hand back a different byte range for the
same segment index, and appending the old partial after that would splice a hole
the concatenation cannot see — a silent wrong result, which is worse than the
loud failure this lane is built to name.
"""

import pytest

from hub.lanes import widepipe_segments as ws
from hub.lanes.widepipe_segments import (
    SegmentDownloader,
    SegmentError,
    Track,
)

SEG = "https://cdn.example/v/seg0.m4s"


def _track(ranges):
    return Track(kind="hls", height=240, bandwidth=1000, init_url="",
                 segments=(SEG,), ranges=ranges)


def _wire(monkeypatch, downloader, *, first, refreshed, log):
    """Fail the first three fetches, let the post-refresh one succeed, and record
    what it was asked for plus whether a partial was still on disk at that moment."""
    calls = {"n": 0}

    def fake_download_one(url, path, headers, proxies, byte_range=None):
        calls["n"] += 1
        part = path.with_name(path.name + ".part")
        if calls["n"] <= 3:
            part.write_bytes(b"a" * 40)      # bytes survived this attempt
            raise SegmentError("segment-short-read", "40 of 100")
        log.append({"byte_range": byte_range,
                    "part_on_disk": part.exists(),
                    "url": url})
        part.unlink(missing_ok=True)
        path.write_bytes(b"a" * 40 + b"b" * 60)
        return 100

    monkeypatch.setattr(downloader, "_download_one", fake_download_one)
    monkeypatch.setattr(downloader, "_refresh_url", lambda item: SEG)
    monkeypatch.setattr(downloader, "_fetch_manifest",
                        lambda item, url: ((url, "manifest"), False))
    monkeypatch.setattr(ws, "parse_manifest", lambda text, url: object())
    monkeypatch.setattr(ws, "choose_tracks",
                        lambda parsed, max_height, prefer_sd: (refreshed, None))
    return calls


def _run(tmp_path, monkeypatch, *, first, refreshed):
    downloader = SegmentDownloader(None, None, {})
    log = []
    _wire(monkeypatch, downloader, first=first, refreshed=refreshed, log=log)
    item = {"itemId": "seg-1", "url": "https://example.test/p", "maxHeight": 480,
            "preferSd": False}
    out, count = downloader._download_track(item, first, "video", tmp_path)
    return out, count, log


def test_control_a_refresh_on_the_same_span_keeps_the_partial(tmp_path, monkeypatch):
    """Nothing moved: the resume stays valid and the bytes stay on disk until the
    final fetch replaces the part with the finished segment."""
    out, count, log = _run(tmp_path, monkeypatch,
                           first=_track(((0, 99),)), refreshed=_track(((0, 99),)))
    assert count == 1
    assert log == [{"byte_range": (0, 99), "part_on_disk": True, "url": SEG}]
    assert out.name == "video.mp4"


def test_a_refresh_that_moved_the_span_drops_the_partial(tmp_path, monkeypatch):
    """The span is now 200-299; the 40 bytes on disk belong to 0-99, so they are
    not a prefix of anything and must not ride the resume."""
    out, count, log = _run(tmp_path, monkeypatch,
                           first=_track(((0, 99),)), refreshed=_track(((200, 299),)))
    assert count == 1
    assert log[0]["byte_range"] == (200, 299), log
    assert log[0]["part_on_disk"] is False, "the stale partial survived"
    assert out.name == "video.mp4"


def test_a_refresh_with_no_byte_ranges_at_all_also_starts_clean(tmp_path, monkeypatch):
    """Whole-file segments carry ranges=(); the old span was a byterange, so the
    partial is still the wrong prefix."""
    out, count, log = _run(tmp_path, monkeypatch,
                           first=_track(((0, 99),)), refreshed=_track(()))
    assert log[0]["byte_range"] is None, log
    assert log[0]["part_on_disk"] is False
