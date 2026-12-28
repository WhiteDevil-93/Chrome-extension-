"""Failing-before controls for audit findings D12-D23 and D68.

These are synthetic protocol/filesystem fixtures, not a claim that a real
DASH/HLS/CENC stream has been certified.  The same file is run against the
preserved pre-fix copy by the audit harness.
"""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

from hub.lanes import lane2_direct
from hub.lanes.lane2_direct import _confined_get, extract_video_url, path_is_media
from hub.lanes.lane3_advanced import Lane3Advanced
from hub.lanes.widepipe_segments import _expand, parse_hls, parse_manifest, choose_tracks


def test_dash_inherits_period_and_adaptation_defaults_and_uses_ceiling():
    text = """<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">
      <Period duration="PT10S">
        <SegmentTemplate timescale="1000" duration="3000" startNumber="4"
          initialization="init-$RepresentationID$.m4s" />
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <SegmentTemplate media="seg-$Number%05d$.m4s" />
          <Representation id="v" bandwidth="1000" />
        </AdaptationSet>
      </Period>
    </MPD>"""
    parsed = parse_manifest(text, "https://cdn.test/master.mpd")
    track = parsed.tracks[0]
    assert track.init_url == "https://cdn.test/init-v.m4s"
    assert track.segments == tuple(
        f"https://cdn.test/seg-{number:05d}.m4s" for number in range(4, 8))


def test_dash_expandsFormatted_tokens_with_or_without_closing_dollar():
    rep = {"id": "v", "bandwidth": "1000"}
    assert _expand("seg-$Number%05d-$Time%03d.m4s", rep, 7, 123) == "seg-00007-123.m4s"
    assert _expand("seg-$Number%05d$-$Time%03d$.m4s", rep, 7, 123) == "seg-00007-123.m4s"


def test_dash_negative_repeat_uses_period_end_and_next_explicit_start():
    template = """<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT10S">
      <Period><AdaptationSet contentType="video" mimeType="video/mp4">
        <Representation id="v" bandwidth="1000">
          <SegmentTemplate initialization="init.m4s" media="seg-$Number$.m4s" timescale="1000">
            <SegmentTimeline><S d="3000" r="-1" /></SegmentTimeline>
          </SegmentTemplate>
        </Representation>
      </AdaptationSet></Period>
    </MPD>"""
    assert len(parse_manifest(template, "https://cdn.test/master.mpd").tracks[0].segments) == 4
    with_next = template.replace(
        '<S d="3000" r="-1" />',
        '<S d="3000" r="-1" /><S t="6000" d="3000" r="0" />')
    # The next explicit start bounds the first run to two segments; the second
    # S contributes one more, independent of the Period's ten-second duration.
    assert len(parse_manifest(with_next, "https://cdn.test/master.mpd").tracks[0].segments) == 3


def test_hls_master_retains_and_selects_the_matching_audio_group():
    text = """#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",URI="audio-en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",NAME="Other",URI="audio-other.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360,AUDIO="aac"
video.m3u8
"""
    parsed = parse_hls(text, "https://cdn.test/master.m3u8")
    assert [track.kind for track in parsed.tracks] == ["video", "audio", "audio"]
    video, audio = choose_tracks(parsed)
    assert video.playlist_url == "https://cdn.test/video.m3u8"
    assert audio.group_id == "aac"
    assert audio.playlist_url == "https://cdn.test/audio-en.m3u8"


class _Response:
    def __init__(self, status, headers=None, body=b""):
        self.status_code = status
        self.headers = headers or {}
        self.body = body
        self.closed = False

    def iter_content(self, _size=1):
        yield self.body

    def close(self):
        self.closed = True


def test_redirect_exhaustion_is_an_error_and_short_chain_still_succeeds(monkeypatch):
    monkeypatch.setattr(
        lane2_direct.requests, "get",
        lambda *args, **kwargs: _Response(302, {"Location": "/loop"}))
    with pytest.raises(requests.TooManyRedirects):
        _confined_get("https://cdn.test/loop", {}, None, 1)

    answers = iter([_Response(302, {"Location": "/final"}), _Response(200, body=b"ok")])
    monkeypatch.setattr(lane2_direct.requests, "get", lambda *args, **kwargs: next(answers))
    response = _confined_get("https://cdn.test/start", {}, None, 1)
    assert response.status_code == 200
    assert b"".join(response.iter_content()) == b"ok"


def test_stream_suffixes_match_the_shared_vocabulary_but_images_do_not_become_video():
    data = json.loads((Path(__file__).parents[1] / "hub" / "media-kinds.json").read_text())
    for kind in ("video", "audio"):
        for extension in data[kind]:
            assert path_is_media(f"https://cdn.test/asset.{extension}?signed=1"), extension
    for kind in ("image", "gif"):
        for extension in data[kind]:
            assert not path_is_media(f"https://cdn.test/asset.{extension}"), extension


def test_json_escaped_media_url_is_decoded_before_resolution():
    html = '{"src":"https:\\/\\/cdn.test\\/v.mp4?a=1\\u0026b=2"}'
    assert extract_video_url(html, "https://site.test/watch") == (
        "https://cdn.test/v.mp4?a=1&b=2")


def test_extensionless_mpd_is_detected_by_body_and_by_disk_sniff(tmp_path):
    text = ('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011">'
            '<Period><AdaptationSet contentType="video" mimeType="video/mp4">'
            '<Representation id="v" bandwidth="1"><SegmentList>'
            '<Initialization sourceURL="init.m4s"/><SegmentURL media="seg.m4s"/>'
            '</SegmentList></Representation></AdaptationSet></Period></MPD>')
    parsed = parse_manifest(text, "https://cdn.test/signed-without-suffix")
    assert parsed.kind == "dash"
    assert parsed.tracks[0].segments == ("https://cdn.test/seg.m4s",)

    from hub.disk import LANDING_MANIFEST, landing_kind, sniff_container
    path = tmp_path / "landing"
    path.write_text(text)
    assert sniff_container(path) == ".mpd"
    assert landing_kind(path) == LANDING_MANIFEST


def test_advanced_audio_policy_and_cleanup_preserve_alternate_outputs(tmp_path, monkeypatch):
    from hub.disk import DiskManager

    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    disk = DiskManager(tmp_path)

    class DB:
        def update_item(self, *args, **kwargs):
            pass

        def stamp_request(self, *args, **kwargs):
            pass

    jobs = SimpleNamespace(item_subdir=lambda _item: None, db=DB())
    lane = Lane3Advanced(disk, jobs, None)
    seen = {}

    def fake_run(cmd, part_path, _item_id, _progress):
        seen["cmd"] = cmd
        part_path.with_name(part_path.name + ".mp4").write_bytes(b"v" * 100)
        part_path.with_name(part_path.name + ".m4a").write_bytes(b"a" * 20)
        part_path.with_name(part_path.name + ".f1.m4a").write_bytes(b"f" * 5)
        return 0, "", False

    lane._run = fake_run
    result = lane.fetch_item({
        "itemId": "audio-item", "url": "https://site.test/watch",
        "finalName": "clip", "metadata": {"kind": "audio"},
    })
    command = seen["cmd"]
    assert command[command.index("--format") + 1] == "bestaudio/best"
    assert "--reject-title" not in command
    assert "--merge-output-format" not in command
    part = disk.part_path("clip")
    assert part.read_bytes() == b"a" * 20
    assert part.with_name(part.name + ".mp4").read_bytes() == b"v" * 100
    assert not part.with_name(part.name + ".f1.m4a").exists()
    assert result["bytesDone"] == 20


def test_hls_master_fetch_loads_video_and_alternate_audio(tmp_path, monkeypatch):
    from hub.disk import DiskManager
    from hub.lanes.widepipe_segments import SegmentDownloader

    master_url = "https://cdn.test/master.m3u8"
    video_url = "https://cdn.test/video.m3u8"
    audio_url = "https://cdn.test/audio.m3u8"
    master = ("#EXTM3U\n"
              "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aac\",URI=\"audio.m3u8\"\n"
              "#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360,AUDIO=\"aac\"\n"
              "video.m3u8\n")
    media = "#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST\n"
    loads = {
        master_url: (master_url, master),
        video_url: (video_url, media),
        audio_url: (audio_url, media),
    }
    disk = DiskManager(tmp_path)
    jobs = SimpleNamespace(item_subdir=lambda _item: None)
    downloader = SegmentDownloader(jobs, disk)
    monkeypatch.setattr(downloader, "_load", lambda _item, url: loads[url])
    downloaded = []

    def fake_download(_item, track, name, directory, on_progress=None):
        downloaded.append((name, track.kind))
        path = directory / f"{name}.mp4"
        path.write_bytes(name.encode())
        return path, 1

    monkeypatch.setattr(downloader, "_download_track", fake_download)
    result = downloader.fetch({"itemId": "hls-item", "url": master_url, "finalName": "clip"})
    assert downloaded == [("video", "video"), ("audio", "audio")]
    assert result["audio"].endswith("audio.mp4")
    assert result["manifestUrl"] == video_url


def test_audio_hint_labels_an_otherwise_unknown_hls_media_playlist():
    parsed = parse_manifest("#EXTM3U\n#EXTINF:1,\naudio.aac\n", "https://cdn.test/signed", "audio")
    assert parsed.tracks[0].kind == "audio"


def test_advanced_cleanup_preserves_non_fragment_alternate(tmp_path, monkeypatch):
    from hub.disk import DiskManager

    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    disk = DiskManager(tmp_path)

    class DB:
        def update_item(self, *args, **kwargs):
            pass

        def stamp_request(self, *args, **kwargs):
            pass

    lane = Lane3Advanced(disk, SimpleNamespace(item_subdir=lambda _item: None, db=DB()), None)

    def fake_run(_cmd, part_path, _item_id, _progress):
        part_path.with_name(part_path.name + ".mp4").write_bytes(b"v" * 100)
        part_path.with_name(part_path.name + ".m4a").write_bytes(b"a" * 20)
        part_path.with_name(part_path.name + ".f1.mp4").write_bytes(b"f" * 5)
        return 0, "", False

    lane._run = fake_run
    lane.fetch_item({"itemId": "video-item", "url": "https://cdn.test/video.mp4",
                     "finalName": "clip", "metadata": {"kind": "video"}})
    part = disk.part_path("clip")
    assert part.read_bytes() == b"v" * 100
    assert part.with_name(part.name + ".m4a").read_bytes() == b"a" * 20
    assert not part.with_name(part.name + ".f1.mp4").exists()


def _enqueue_sequence(tmp_hub):
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-sequence",
        "items": [{"itemId": "item-sequence", "url": "https://cdn.test/video.mp4",
                   "namingHint": "sequence", "laneTag": "server-safe", "priority": 50}],
        "downloadRoot": "Downloads", "source": "extension",
    })
    assert response.status_code == 200, response.text
    return tmp_hub.db.get_item("item-sequence")


def test_416_with_complete_part_finalizes_without_a_second_request(tmp_hub, pair_token, monkeypatch):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    item = _enqueue_sequence(tmp_hub)
    tmp_hub.db.update_item(item["itemId"], ackedChunks=lane2_direct._acked_from_bytes(4), bytesDone=4)
    part = tmp_hub.disk.part_path(item["finalName"], "Downloads")
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"old!")
    calls = []

    def respond(_url, headers, _proxies, _timeout):
        calls.append(dict(headers))
        return _Response(416, {"Content-Range": "bytes */4", "Content-Type": "video/mp4"})

    monkeypatch.setattr(lane2_direct, "_confined_get", respond)
    lane = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry), tmp_hub.telemetry)
    result = lane.fetch_item(tmp_hub.db.get_item(item["itemId"]))
    assert result["bytesDone"] == 4
    assert len(calls) == 1
    assert part.read_bytes() == b"old!"


def test_416_with_stale_part_resets_then_plain_200_replaces_bytes(tmp_hub, pair_token, monkeypatch):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    item = _enqueue_sequence(tmp_hub)
    tmp_hub.db.update_item(item["itemId"], ackedChunks=lane2_direct._acked_from_bytes(8), bytesDone=8)
    part = tmp_hub.disk.part_path(item["finalName"], "Downloads")
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"old!")
    calls = []

    def respond(_url, headers, _proxies, _timeout):
        calls.append(dict(headers))
        if len(calls) == 1:
            return _Response(416, {"Content-Range": "bytes */8", "Content-Type": "video/mp4"})
        return _Response(200, {"Content-Type": "video/mp4", "Content-Length": "8"}, b"new-data")

    monkeypatch.setattr(lane2_direct, "_confined_get", respond)
    lane = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry), tmp_hub.telemetry)
    result = lane.fetch_item(tmp_hub.db.get_item(item["itemId"]))
    assert result["bytesDone"] == 8
    assert len(calls) == 2
    assert "Range" not in calls[1]
    assert part.read_bytes() == b"new-data"
    assert not part.with_name(part.name + "2").exists()
