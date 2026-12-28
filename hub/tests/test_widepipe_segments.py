"""Segment parsing and the hub-fetched segment path (no real websites)."""

from __future__ import annotations

import json
import shutil
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from hub.jobs import JobManager
from hub.lanes.widepipe_segments import (
    SegmentDownloader,
    SegmentError,
    choose_tracks,
    parse_dash,
    parse_hls,
)

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "cenc" / "frag"
KID = "00112233-4455-6677-8899-aabbccddeeff"
AUDIO_KID = "ffee9922-1133-4455-6677-8899aabbccdd"
KEY_B64 = "ABEiM0RVZneImaq7zN3u_w"


def _dash_list() -> str:
    return f"""<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
 <Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="{KID}" />
  <Representation id="v" height="120" bandwidth="1000">
   <BaseURL>https://cdn.example/v/</BaseURL>
   <SegmentList>
    <Initialization sourceURL="init.m4s" />
    <SegmentURL media="seg0.m4s" /><SegmentURL media="seg1.m4s" /><SegmentURL media="seg2.m4s" />
   </SegmentList>
  </Representation>
 </AdaptationSet></Period></MPD>"""


def test_dash_segment_list_keeps_the_declared_order():
    parsed = parse_dash(_dash_list(), "https://cdn.example/master.mpd")
    track = parsed.tracks[0]
    assert track.init_url == "https://cdn.example/v/init.m4s"
    assert track.segments == (
        "https://cdn.example/v/seg0.m4s",
        "https://cdn.example/v/seg1.m4s",
        "https://cdn.example/v/seg2.m4s",
    )


def test_dash_segment_template_expands_number():
    text = """<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
 <Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <Representation id="v" height="540" bandwidth="2000">
   <SegmentTemplate initialization="init-$RepresentationID$.m4s"
     media="chunk-$Number$.m4s" startNumber="1">
    <SegmentTimeline><S d="3000" r="2" /></SegmentTimeline>
   </SegmentTemplate>
  </Representation>
 </AdaptationSet></Period></MPD>"""
    parsed = parse_dash(text, "https://cdn.example/master.mpd")
    assert parsed.tracks[0].segments == (
        "https://cdn.example/chunk-1.m4s",
        "https://cdn.example/chunk-2.m4s",
        "https://cdn.example/chunk-3.m4s",
    )


def test_dash_template_without_duration_uses_max_segment_duration_and_time():
    # Unified Streaming tears-of-steel shape: SegmentTemplate with timescale
    # and $Time$ but no duration; MPD carries maxSegmentDuration="PT5S".
    text = """<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"
  mediaPresentationDuration="PT12M14S" maxSegmentDuration="PT5S">
 <Period duration="PT12M14S"><AdaptationSet contentType="video" mimeType="video/mp4">
  <Representation id="v" height="540" bandwidth="2000">
   <SegmentTemplate timescale="600"
     initialization="tears-of-steel-$RepresentationID$.dash"
     media="tears-of-steel-$RepresentationID$-$Time$.dash" />
  </Representation>
 </AdaptationSet></Period></MPD>"""
    parsed = parse_dash(text, "https://cdn.example/tears.ism/.mpd")
    assert parsed.tracks[0].init_url == "https://cdn.example/tears.ism/tears-of-steel-v.dash"
    assert len(parsed.tracks[0].segments) == 147
    assert parsed.tracks[0].segments[0] == "https://cdn.example/tears.ism/tears-of-steel-v-0.dash"
    assert parsed.tracks[0].segments[1] == "https://cdn.example/tears.ism/tears-of-steel-v-3000.dash"


def test_hls_media_playlist_order_and_init():
    text = """#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI="init.mp4"
#EXTINF:1.0,
one.m4s
#EXTINF:1.0,
two.m4s
#EXTINF:1.0,
three.m4s
#EXT-X-ENDLIST
"""
    parsed = parse_hls(text, "https://cdn.example/media.m3u8")
    track = parsed.tracks[0]
    assert track.init_url == "https://cdn.example/init.mp4"
    assert track.segments == (
        "https://cdn.example/one.m4s",
        "https://cdn.example/two.m4s",
        "https://cdn.example/three.m4s",
    )


def test_quality_selection_respects_cap_and_sd_preference():
    text = _dash_list().replace('height="120"', 'height="1080"')
    parsed = parse_dash(text, "https://cdn.example/master.mpd")
    assert choose_tracks(parsed, max_height=540)[0].height == 1080  # only track
    text2 = _dash_list().replace(
        '<Representation id="v" height="120" bandwidth="1000">',
        '<Representation id="v" height="540" bandwidth="1000">')
    parsed2 = parse_dash(text2, "https://cdn.example/master.mpd")
    assert choose_tracks(parsed2, max_height=540, prefer_sd=True)[0].height == 540


def _dash_audio_only() -> str:
    return f"""<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
 <Period><AdaptationSet contentType="audio" mimeType="audio/mp4">
  <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="{KID}" />
  <Representation id="a" bandwidth="128000">
   <SegmentList>
    <Initialization sourceURL="http://cdn.example/a/init.m4s" />
    <SegmentURL media="http://cdn.example/a/seg0.m4s" />
   </SegmentList>
  </Representation>
 </AdaptationSet></Period></MPD>"""


def _dash_video_audio() -> str:
    return """<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
 <Period>
  <AdaptationSet contentType="video" mimeType="video/mp4">
   <Representation id="v" height="540" bandwidth="1000000">
    <SegmentList>
     <SegmentURL media="http://cdn.example/v/seg0.m4s" />
    </SegmentList>
   </Representation>
  </AdaptationSet>
  <AdaptationSet contentType="audio" mimeType="audio/mp4">
   <Representation id="a" bandwidth="128000">
    <SegmentList>
     <SegmentURL media="http://cdn.example/a/seg0.m4s" />
    </SegmentList>
   </Representation>
  </AdaptationSet>
 </Period>
</MPD>"""


def test_audio_only_manifest_reports_one_track():
    parsed = parse_dash(_dash_audio_only(), "https://cdn.example/audio.mpd")
    video, audio = choose_tracks(parsed)
    assert video is not None and video.kind == "audio"
    assert audio is None, "one track reported twice downloads twice and muxes two audio streams in"


def test_video_only_manifest_reports_no_audio():
    parsed = parse_dash(_dash_list(), "https://cdn.example/master.mpd")
    video, audio = choose_tracks(parsed)
    assert video is not None and video.kind == "video"
    assert audio is None


def test_video_plus_audio_manifest_keeps_two_distinct_tracks():
    parsed = parse_dash(_dash_video_audio(), "https://cdn.example/av.mpd")
    video, audio = choose_tracks(parsed)
    assert video is not None and video.kind == "video"
    assert audio is not None and audio.kind == "audio"
    assert audio is not video


def test_dash_track_carries_the_content_kid_the_manifest_declares():
    """Audit 3.4: the mux has to pick the audio key by the track's KID, so
    the parser keeps the manifest's cenc:default_KID on the track."""
    parsed = parse_dash(_dash_list(), "https://cdn.example/master.mpd")
    assert parsed.tracks[0].kid == KID


def test_a_representation_kid_overrides_the_adaption_kid():
    text = f"""<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
 <Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="{KID}" />
  <Representation id="v" height="120" bandwidth="1000">
   <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="{AUDIO_KID}" />
   <SegmentList><SegmentURL media="seg0.m4s" /></SegmentList>
  </Representation>
 </AdaptationSet></Period></MPD>"""
    parsed = parse_dash(text, "https://cdn.example/master.mpd")
    assert parsed.tracks[0].kid == AUDIO_KID


def test_a_track_without_content_protection_has_no_kid():
    text = """<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
 <Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <Representation id="v" height="120" bandwidth="1000">
   <SegmentList><SegmentURL media="seg0.m4s" /></SegmentList>
  </Representation>
 </AdaptationSet></Period></MPD>"""
    parsed = parse_dash(text, "https://cdn.example/master.mpd")
    assert parsed.tracks[0].kid == ""


class _Server:
    def __init__(self, *, manifest_403=False, segment_500=False, segment_403=False,
                 manifest_cf403=False, segment_cf403=False, page_has_link=True,
                 audio=False):
        self.manifest_403 = manifest_403
        self.segment_500 = segment_500
        self.segment_403 = segment_403
        self.manifest_cf403 = manifest_cf403
        self.segment_cf403 = segment_cf403
        self.page_has_link = page_has_link
        self.audio = audio
        self.old_hits = 0
        self.seg_hits = {}
        self.port = 0
        outer = self

        class H(BaseHTTPRequestHandler):
            def _send(self, status, body, ctype="application/dash+xml", extra=None):
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                for name, value in (extra or {}).items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                path = self.path.split("?")[0]
                if path == "/old.mpd":
                    outer.old_hits += 1
                    if outer.manifest_403:
                        return self._send(403, b"expired", "text/plain")
                    return self._manifest()
                if path == "/fresh.mpd":
                    if outer.manifest_cf403:
                        return self._send(403, b"challenge", "text/plain", CF_HEADERS)
                    return self._manifest()
                if path == "/page":
                    link = f'<video src="http://127.0.0.1:{outer.port}/fresh.mpd"></video>' if outer.page_has_link else "<p>no media</p>"
                    return self._send(200, link.encode(), "text/html")
                if path == "/init.m4s":
                    return self._send(200, (FIXTURE / "init.m4s").read_bytes(), "video/mp4")
                if path.startswith("/seg") and path.endswith(".m4s"):
                    outer.seg_hits[path] = outer.seg_hits.get(path, 0) + 1
                    if outer.segment_500 and path == "/seg1.m4s":
                        return self._send(500, b"boom", "text/plain")
                    if outer.segment_403 and path == "/seg1.m4s":
                        return self._send(403, b"denied", "text/plain")
                    if outer.segment_cf403 and path == "/seg1.m4s":
                        return self._send(403, b"challenge", "text/plain", CF_HEADERS)
                    return self._send(200, (FIXTURE / path.lstrip("/")).read_bytes(), "video/mp4")
                if path == "/licence":
                    return self._send(200, b"{}", "application/json")
                return self._send(404, b"no", "text/plain")

            def _manifest(self):
                audio_block = ""
                if outer.audio:
                    audio_block = f"""
  <AdaptationSet contentType="audio" mimeType="audio/mp4">
   <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="{AUDIO_KID}" />
   <Representation id="a" bandwidth="500">
    <SegmentList>
     <Initialization sourceURL="http://127.0.0.1:{outer.port}/init.m4s" />
     <SegmentURL media="http://127.0.0.1:{outer.port}/seg0.m4s" />
     <SegmentURL media="http://127.0.0.1:{outer.port}/seg1.m4s" />
    </SegmentList>
   </Representation>
  </AdaptationSet>"""
                body = f"""<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013"
     xmlns:clearkey="http://dashif.org/guidelines/clearKey" type="static">
 <Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="{KID}" />
  <ContentProtection schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b">
   <clearkey:Laurl>http://127.0.0.1:{outer.port}/licence</clearkey:Laurl>
  </ContentProtection>
  <Representation id="v" height="120" bandwidth="1000">
   <SegmentList>
    <Initialization sourceURL="http://127.0.0.1:{outer.port}/init.m4s" />
    <SegmentURL media="http://127.0.0.1:{outer.port}/seg0.m4s" />
    <SegmentURL media="http://127.0.0.1:{outer.port}/seg1.m4s" />
    <SegmentURL media="http://127.0.0.1:{outer.port}/seg2.m4s" />
   </SegmentList>
  </Representation>
 </AdaptationSet>{audio_block}</Period></MPD>""".encode()
                return self._send(200, body)

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                body = json.dumps({"keys": [{"kty": "oct", "k": KEY_B64, "kid": KEY_B64}],
                                   "type": "temporary"}).encode()
                return self._send(200, body, "application/json")

            def log_message(self, *_a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.httpd.server_address[1]
        import threading
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.httpd.shutdown()
        self.httpd.server_close()


CF_HEADERS = {"cf-mitigated": "challenge", "server": "cloudflare",
              "cf-ray": "68f0a1b2c3d4e5-EWR"}


def _enqueue(tmp_hub, url, referer=None):
    item_id = f"item-seg-{time.time_ns()}"
    payload = {
        "jobId": f"job-seg-{time.time_ns()}",
        "items": [{"itemId": item_id, "url": url, "namingHint": "seg-demo",
                   "laneTag": "widepipe", "referer": referer,
                   "metadata": {}}],
        "downloadRoot": "Downloads", "source": "extension",
    }
    response = tmp_hub.client.post("/enqueue", json=payload)
    assert response.status_code == 200, response.text
    return item_id


def _wait(tmp_hub, item_id, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        item = tmp_hub.db.get_item(item_id)
        # RT-EXPIRED: `expired` is terminal too, so a dead signed link must not
        # look like a hang here — it is the answer, not a timeout.
        if item and item.get("status") in ("complete", "failed", "expired", "cancelled"):
            return item
        time.sleep(0.1)
    raise AssertionError(f"{item_id} did not settle")


def _targets(tmp_path):
    path = tmp_path / "targets-segments.toml"
    path.write_text(
        'version = 1\n[allow]\nloopback = ["127.0.0.1", "localhost", "::1"]\n'
        '[auth]\nrequired = false\n[licence]\nurl_template = ""\nbody_style = "raw"\n'
        '[plugins]\nclearkey = "plugins/licence_clearkey.py"\n'
        'mp4decrypt = "plugins/mp4decrypt_executor.py"\n', encoding="utf-8")
    return path


def test_hub_fetches_segments_then_widepipe_decrypts(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server() as server:
        url = f"http://127.0.0.1:{server.port}/fresh.mpd"
        item_id = _enqueue(tmp_hub, url)
        item = _wait(tmp_hub, item_id)
        assert item["status"] == "complete", item
        assert item["segmentsFetched"] == 3
        assert item["segmentsSource"] == "hub"
        assert item["executed"] == 1
        final = Path(item["output"])
        assert final.is_file()
        import subprocess
        probe = subprocess.run(["ffmpeg", "-v", "error", "-i", str(final), "-f", "null", "-"],
                               capture_output=True, text=True)
        assert probe.returncode == 0, probe.stderr
        assert not (tmp_hub.disk._dir("Downloads") / f".{item_id}-segments").exists()


def test_expired_manifest_refreshes_from_the_page(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(manifest_403=True) as server:
        url = f"http://127.0.0.1:{server.port}/old.mpd"
        page = f"http://127.0.0.1:{server.port}/page"
        item_id = _enqueue(tmp_hub, url, referer=page)
        item = _wait(tmp_hub, item_id)
        assert item["status"] == "complete", item
        assert item["segmentsFetched"] == 3


def test_refresh_failure_is_signing_expired_and_cleans_up(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(manifest_403=True, page_has_link=False) as server:
        url = f"http://127.0.0.1:{server.port}/old.mpd"
        page = f"http://127.0.0.1:{server.port}/page"
        item_id = _enqueue(tmp_hub, url, referer=page)
        item = _wait(tmp_hub, item_id, timeout=30)
        # RT-EXPIRED: a dead signed link files `expired`, not `failed`. It is
        # still re-armable (retry_item accepts both) and the .part is still
        # wreckage-free, which is what the rest of this test proves.
        assert item["status"] == "expired", item
        assert item["errorClass"] == "signing-expired"
        assert "fresh token" in (item["errorCode"] or "")
        assert not (tmp_hub.disk._dir("Downloads") / f".{item_id}-segments").exists()


def test_segment_failure_midway_leaves_no_partial_files(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(segment_500=True) as server:
        url = f"http://127.0.0.1:{server.port}/fresh.mpd"
        item_id = _enqueue(tmp_hub, url)
        item = _wait(tmp_hub, item_id, timeout=60)
        assert item["status"] == "failed"
        # An http-500 segment is engine-failed; only a 403 is an expiry shape.
        assert item["errorClass"] == "engine-failed"
        assert "seg1.m4s" in (item["errorCode"] or "")
        assert not (tmp_hub.disk._dir("Downloads") / f".{item_id}-segments").exists()
        assert list(tmp_hub.disk._dir("Downloads").glob("*.part")) == []


def test_segment_403_stays_signing_expired(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(segment_403=True) as server:
        url = f"http://127.0.0.1:{server.port}/fresh.mpd"
        item_id = _enqueue(tmp_hub, url)
        item = _wait(tmp_hub, item_id, timeout=60)
        assert item["status"] == "expired", item  # RT-EXPIRED: dead link, not failure
        assert item["errorClass"] == "signing-expired"
        assert "seg1.m4s" in (item["errorCode"] or "")


def test_cloudflare_manifest_403_names_the_ua_binding(tmp_hub, tmp_path):
    """A cf_clearance bound to a different User-Agent answers 403 at the
    edge: the item must name auth-wall, not signing-expired — refreshing the
    token or re-scraping the page cannot fix the binding."""
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(manifest_cf403=True) as server:
        url = f"http://127.0.0.1:{server.port}/fresh.mpd"
        item_id = _enqueue(tmp_hub, url)
        item = _wait(tmp_hub, item_id, timeout=30)
        assert item["status"] == "failed"
        assert item["errorClass"] == "auth-wall"
        assert "Cloudflare" in (item["errorCode"] or "")
        assert "cf_clearance" in (item["errorCode"] or "")


def test_cloudflare_segment_403_fails_fast_and_named(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(segment_cf403=True) as server:
        url = f"http://127.0.0.1:{server.port}/fresh.mpd"
        item_id = _enqueue(tmp_hub, url)
        item = _wait(tmp_hub, item_id, timeout=60)
        assert item["status"] == "failed"
        assert item["errorClass"] == "auth-wall"
        assert "seg1.m4s" in (item["errorCode"] or "")
        # Named on the first hit: no retry backoff, no page refresh.
        assert server.seg_hits.get("/seg1.m4s") == 1


def test_fetch_surfaces_the_audio_tracks_kid(tmp_hub):
    """Audit 3.4, plumbing half: a video+audio manifest names the audio's
    ContentProtection separately from the video's, and the downloader hands
    that KID to the lane so the mux picks the right key."""
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    downloader = SegmentDownloader(jobs, tmp_hub.disk, {})
    with _Server(audio=True) as server:
        url = f"http://127.0.0.1:{server.port}/fresh.mpd"
        result = downloader.fetch({
            "itemId": f"item-kid-{time.time_ns()}", "url": url,
            "finalName": "clip.mp4"})
        shutil.rmtree(result["tempDir"], ignore_errors=True)
    assert result["audioKid"] == AUDIO_KID
    assert result["audio"]
    assert result["video"]


def test_a_header_the_wire_cannot_carry_is_named_before_the_request(tmp_hub):
    """Audit 2.4, segment half: a captured header value outside latin-1 used
    to die at socket send as a bare codec error; the lane now names the
    header before the first request goes out."""
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    downloader = SegmentDownloader(jobs, tmp_hub.disk, {})
    with pytest.raises(SegmentError) as caught:
        downloader.fetch({
            "itemId": f"item-hdr-{time.time_ns()}",
            "url": "https://cdn.example/v.mpd", "finalName": "clip.mp4",
            "headers": {"x-csrf-token": "tökén-漢字"}})
    assert caught.value.error == "engine-failed"
    assert "x-csrf-token" in caught.value.code


def _byterange_manifest() -> str:
    return (
        "#EXTM3U\n"
        "#EXT-X-VERSION:4\n"
        "#EXT-X-TARGETDURATION:4\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXT-X-BYTERANGE:100@0\n"
        "seg0.bin\n"
        "#EXT-X-BYTERANGE:100\n"
        "seg1.bin\n"
        "#EXT-X-ENDLIST\n"
    )


def test_parse_hls_byterange_ranges_are_exact_and_cumulative():
    parsed = parse_hls(_byterange_manifest(), "https://cdn.example/v/p.m3u8")
    track = parsed.tracks[0]
    assert track.segments == (
        "https://cdn.example/v/seg0.bin",
        "https://cdn.example/v/seg1.bin",
    )
    assert track.ranges == ((0, 99), (100, 199))


def test_download_one_asks_for_the_exact_range(tmp_path, monkeypatch):
    seen = {}

    class Resp:
        status_code = 206

        def iter_content(self, size):
            yield b"x" * 10

        def close(self):
            pass

    def fake_get(url, headers, proxies):
        seen["headers"] = dict(headers)
        return Resp()

    dl = SegmentDownloader(None, None, {})
    monkeypatch.setattr(dl, "_get", fake_get)
    path = tmp_path / "seg.bin"
    written = dl._download_one("https://cdn.example/v/seg0.bin", path,
                               {}, None, (0, 99))
    assert seen["headers"]["Range"] == "bytes=0-99"
    assert written == 10
    assert path.read_bytes() == b"x" * 10


def test_download_one_names_a_server_that_ignores_the_range(tmp_path, monkeypatch):
    class Resp:
        status_code = 200

        def iter_content(self, size):
            yield b"x"

        def close(self):
            pass

    dl = SegmentDownloader(None, None, {})
    monkeypatch.setattr(dl, "_get", lambda url, headers, proxies: Resp())
    with pytest.raises(SegmentError) as exc:
        dl._download_one("https://cdn.example/v/seg0.bin", tmp_path / "s.bin",
                         {}, None, (0, 99))
    assert exc.value.error == "byterange-ignored"


def test_a_dead_segment_link_is_not_blamed_on_the_engine(tmp_path, monkeypatch):
    """RT-EXPIRED: a 410 segment is the signed link dying, not a missing
    mp4decrypt — the engine had not been reached yet."""
    class Resp:
        status_code = 410

        def close(self):
            pass

    dl = SegmentDownloader(None, None, {})
    monkeypatch.setattr(dl, "_get", lambda url, headers, proxies: Resp())
    with pytest.raises(SegmentError) as exc:
        dl._download_one("https://cdn.example/v/seg0.bin", tmp_path / "s.bin", {}, None)
    assert exc.value.error == "signing-expired", exc.value.error
    assert "http-410" in exc.value.code, exc.value.code


def test_a_dead_manifest_link_is_not_blamed_on_the_engine(monkeypatch):
    """The 8 live `manifest http-410` rows were all filed engine-failed, on a
    config where the engine was switched off — the label was never the cause."""
    class Resp:
        status_code = 410

        def close(self):
            pass

    dl = SegmentDownloader(None, None, {})
    monkeypatch.setattr(dl, "_get",
                        lambda url, headers, proxies, allow_redirects=False: Resp())
    with pytest.raises(SegmentError) as exc:
        dl._fetch_manifest({"url": "https://cdn.example/v/p.m3u8"},
                           "https://cdn.example/v/p.m3u8")
    assert exc.value.error == "signing-expired", exc.value.error
    assert "http-410" in exc.value.code, exc.value.code


def test_a_real_engine_failure_keeps_its_own_name(monkeypatch):
    """The 410 carve-out must not swallow a genuine 500."""
    class Resp:
        status_code = 500

        def close(self):
            pass

    dl = SegmentDownloader(None, None, {})
    monkeypatch.setattr(dl, "_get",
                        lambda url, headers, proxies, allow_redirects=False: Resp())
    with pytest.raises(SegmentError) as exc:
        dl._fetch_manifest({"url": "https://cdn.example/v/p.m3u8"},
                           "https://cdn.example/v/p.m3u8")
    assert exc.value.error == "engine-failed", exc.value.error


# RT-SEGTIMEOUT: one scalar used to cover connect and read, and the read half is
# what killed three live segment pulls the same evening - each labelled
# "ReadTimeout: SOCKSHTTPSConnectionPool(host='cache-slc-fbs-0x.gff.network',
# port=443): Read timed out. (read timeout=60.0)" after it had already delivered
# 78.0 MB, 63.1 MB and 1.8 MB. Every hub pull here leaves the house through Tor
# (hidden_pull), so the read budget widens while a proxy is in play; an operator
# who pins widepipe.segmentTimeoutSec still wins outright.

PROXY = {"http": "socks5h://127.0.0.1:9055", "https": "socks5h://127.0.0.1:9055"}


def test_the_segment_read_budget_is_unchanged_off_a_proxy():
    """Control first: the flat 60s the lane has always had is still the answer."""
    assert SegmentDownloader(None, None, {})._timeout() == 60.0
    assert SegmentDownloader(None, None, {})._timeout(None) == 60.0
    # ...and only the proxied hop, the one every hidden_pull item rides, gets wider.
    assert SegmentDownloader(None, None, {})._timeout(PROXY) == 120.0


def test_a_pinned_segment_timeout_beats_the_proxy_multiplier():
    """A number somebody typed is not silently overridden by a default."""
    dl = SegmentDownloader(None, None, {"widepipe": {"segmentTimeoutSec": 30}})
    assert dl._timeout(PROXY) == 30.0
    assert dl._timeout(None) == 30.0


def test_a_pinned_timeout_above_the_default_survives_too():
    dl = SegmentDownloader(None, None, {"widepipe": {"segmentTimeoutSec": 180}})
    assert dl._timeout(PROXY) == 180.0
    assert dl._timeout(None) == 180.0


def test_the_budget_reaches_the_request_not_just_the_helper(monkeypatch):
    """_get is the wire: the number has to leave the helper and hit requests."""
    seen = {}

    class _Response:
        def __init__(self, url):
            self.status_code = 200
            self.headers = {}
            self.url = url

        def close(self):
            pass

    def fake_get(url, headers=None, proxies=None, timeout=None, allow_redirects=True):
        seen.update(timeout=timeout, proxies=proxies, allow_redirects=allow_redirects)
        return _Response(url)

    monkeypatch.setattr("hub.lanes.widepipe_segments.requests.get", fake_get)
    downloader = SegmentDownloader(None, None, {})
    downloader._get("https://origin.test/manifest.m3u8", {"User-Agent": "x"}, PROXY,
                    allow_redirects=False)
    assert seen["timeout"] == 120.0, seen
    assert seen["allow_redirects"] is False, seen
    assert seen["proxies"] is PROXY, seen


def test_the_segment_read_budget_is_announced_at_boot(capsys):
    """The number that killed three pulls is now visible without opening source.

    Both shapes print, because the proxied hop is wider on purpose and an
    operator reading one number would otherwise wonder which one they got.
    """
    from hub.lanes.lane3_widepipe import Lane3Widepipe
    Lane3Widepipe({}, None, None, None)
    printed = capsys.readouterr().out
    assert "segment read budget 60s direct / 120s proxied" in printed, printed
    assert "widepipe.segmentTimeoutSec pins it" in printed, printed


def test_a_pinned_budget_is_announced_as_the_answer_it_gives(capsys):
    from hub.lanes.lane3_widepipe import Lane3Widepipe
    Lane3Widepipe({"widepipe": {"segmentTimeoutSec": 99}}, None, None, None)
    printed = capsys.readouterr().out
    assert "segment read budget 99s direct / 99s proxied" in printed, printed
