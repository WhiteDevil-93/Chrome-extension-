"""Lane 3-widepipe: dispatch, loopback end-to-end, and named failures."""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from hub.app import choose_lane
from hub.db import TERMINAL_STATUSES
from hub.lanes.lane3_widepipe import _audio_key, _last_json

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "cenc"
KID = "00112233-4455-6677-8899-aabbccddeeff"
KEY_B64 = "ABEiM0RVZneImaq7zN3u_w"


def _fake_ffmpeg(tmp_path: Path, fixture: Path) -> str:
    """Stand-in ffmpeg that copies `fixture` to the last argument (the output)."""
    if Path(fixture).suffix == ".cmd" or __import__("os").name == "nt":
        fake = tmp_path / "fake-ffmpeg.cmd"
        fake.write_text(
            "@echo off\r\n"
            'set "OUT="\r\n'
            ":loop\r\n"
            'if "%~1"=="" goto done\r\n'
            'set "OUT=%~1"\r\n'
            "shift\r\n"
            "goto loop\r\n"
            ":done\r\n"
            f'copy /y "{fixture}" "%OUT%" >nul\r\n',
            encoding="utf-8")
        return str(fake)
    fake = tmp_path / "fake-ffmpeg"
    fake.write_text(
        "#!/bin/sh\n"
        "for last; do :; done\n"
        f'cp "{fixture}" "$last"\n',
        encoding="utf-8")
    fake.chmod(0o755)
    return str(fake)


class _Server:
    def __init__(self, licence_status: int = 200):
        self.licence_status = licence_status
        self.licence_hits = 0
        self.port = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def _send(self, status, body, ctype):
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.path.split("?")[0] != "/manifest.mpd":
                    return self._send(404, b"{}", "application/json")
                body = f"""<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013"
     xmlns:clearkey="http://dashif.org/guidelines/clearKey" type="static">
  <Period><AdaptationSet>
    <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"
      value="cenc" cenc:default_KID="{KID}" />
    <ContentProtection schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b">
      <clearkey:Laurl>http://127.0.0.1:{outer.port}/licence</clearkey:Laurl>
    </ContentProtection>
    <Representation id="v" bandwidth="1000">
      <BaseURL>http://127.0.0.1:{outer.port}/segment/0.m4s</BaseURL>
    </Representation>
  </AdaptationSet></Period>
</MPD>""".encode()
                return self._send(200, body, "application/dash+xml")

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                outer.licence_hits += 1
                if outer.licence_status != 200:
                    return self._send(outer.licence_status, b'{"error":"denied"}',
                                      "application/json")
                body = json.dumps({"keys": [{"kty": "oct", "k": KEY_B64, "kid": KEY_B64}],
                                   "type": "temporary"}).encode()
                return self._send(200, body, "application/json")

            def log_message(self, *_args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.httpd.shutdown()
        self.httpd.server_close()


def _targets(tmp_path: Path) -> Path:
    path = tmp_path / "targets.toml"
    path.write_text(
        'version = 1\n'
        '[allow]\nloopback = ["127.0.0.1", "localhost", "::1"]\n'
        'dev_opt_in_env = "WIDEPIPE_ALLOW_DEV_TARGETS"\n'
        '[auth]\nrequired = false\n'
        '[licence]\nurl_template = ""\nbody_style = "raw"\n'
        '[plugins]\n'
        'clearkey = "plugins/licence_clearkey.py"\n'
        'mp4decrypt = "plugins/mp4decrypt_executor.py"\n',
        encoding="utf-8")
    return path


def _enqueue(tmp_hub, url: str, metadata: dict | None = None) -> str:
    item_id = f"item-wp-{time.time_ns()}"
    payload = {
        "jobId": f"job-wp-{time.time_ns()}",
        "items": [{
            "itemId": item_id,
            "url": url,
            "namingHint": "widepipe-demo",
            "laneTag": "widepipe",
            "metadata": metadata or {},
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    }
    response = tmp_hub.client.post("/enqueue", json=payload)
    assert response.status_code == 200, response.text
    return item_id


def _wait(tmp_hub, item_id: str, timeout: float = 60.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        item = tmp_hub.db.get_item(item_id)
        # The store's own terminal set, not a hand-copied tuple: a row that
        # settles `expired` (RT-EXPIRED) must not read as a timeout here.
        if item and item.get("status") in TERMINAL_STATUSES:
            return item
        time.sleep(0.1)
    raise AssertionError(f"item {item_id} did not settle in {timeout}s")


def _mdat(path: Path) -> bytes:
    import struct

    data = path.read_bytes()
    offset = 0
    chunks = []
    while offset + 8 <= len(data):
        size = struct.unpack(">I", data[offset:offset + 4])[0]
        kind = data[offset + 4:offset + 8]
        header = 8
        if size == 1:
            size = struct.unpack(">Q", data[offset + 8:offset + 16])[0]
            header = 16
        elif size == 0:
            size = len(data) - offset
        if size < header:
            break
        if kind == b"mdat":
            chunks.append(data[offset + header:offset + size])
        offset += size
    return b"".join(chunks)


class _Lane:
    def __init__(self, available: bool = True):
        self._available = available

    def available(self) -> bool:
        return self._available


def test_choose_lane_only_routes_drm_candidates_to_widepipe():
    lane2 = _Lane()
    advanced = _Lane()
    widepipe = _Lane()
    assert choose_lane({"lane": "widepipe"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is widepipe
    assert choose_lane({"lane": "server-safe"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is lane2
    assert choose_lane({"lane": "advanced"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is advanced


def test_widepipe_item_completes_through_the_fixture(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server() as server:
        url = f"http://127.0.0.1:{server.port}/manifest.mpd"
        item_id = _enqueue(tmp_hub, url, {
            "encryptedInput": str(FIXTURE / "sample-cenc.mp4")})
        item = _wait(tmp_hub, item_id)
        assert item["status"] == "complete", item
        assert item["executed"] == 1
        assert item["keyCount"] == 1
        final = tmp_hub.disk.final_path(item["finalName"], subdir="Downloads")
        assert final.is_file()
        assert item["output"] == str(final)
        assert _mdat(final) == _mdat(FIXTURE / "sample-clear.mp4")
        assert server.licence_hits == 1

    rows = tmp_hub.client.get("/api/jobs").json()
    row = next(entry for entry in rows if entry["itemId"] == item_id)
    assert row["executed"] is True
    assert row["keyCount"] == 1
    assert row["output"] == str(final)


def test_csrf_failure_is_named_and_does_not_hang(tmp_hub, tmp_path):
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    with _Server(licence_status=403) as server:
        url = f"http://127.0.0.1:{server.port}/manifest.mpd"
        item_id = _enqueue(tmp_hub, url, {
            "encryptedInput": str(FIXTURE / "sample-cenc.mp4")})
        started = time.time()
        item = _wait(tmp_hub, item_id, timeout=45)
        assert time.time() - started < 45
        assert item["status"] == "failed"
        assert item["errorClass"] == "engine-failed"
        assert "WIDEPIPE_CSRF_TOKEN" in (item["errorCode"] or "")


def test_last_json_reads_single_lines_and_indented_blocks():
    # The CLI's contract is one JSON line; an indented block from any other
    # producer must still parse rather than surfacing as "unparseable".
    assert _last_json('noise\n{"ok": true, "seam": "X"}\n') == {"ok": True, "seam": "X"}
    indented = '{\n  "ok": false,\n  "seam": "NoDeviceConfigured",\n  "error": "boom"\n}'
    assert _last_json(f"mp4decrypt noise\n{indented}\n") == {
        "ok": False, "seam": "NoDeviceConfigured", "error": "boom"}
    assert _last_json('{"a": 1}\n{"b": 2}') == {"b": 2}
    assert _last_json("no json at all") is None
    assert _last_json("") is None


def test_seam_miss_reaches_the_item_as_a_named_failure(tmp_hub, tmp_path):
    """An unresolvable provider seam (exit 3) must name itself on the item,
    not degrade to widepipe-unparseable."""
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    engine["provider"] = "none"
    with _Server() as server:
        url = f"http://127.0.0.1:{server.port}/manifest.mpd"
        item_id = _enqueue(tmp_hub, url, {
            "encryptedInput": str(FIXTURE / "sample-cenc.mp4")})
        item = _wait(tmp_hub, item_id, timeout=45)
        assert item["status"] == "failed"
        assert item["errorClass"] == "engine-failed"
        assert "NoDeviceConfigured" in (item["errorCode"] or "")


def test_missing_engine_is_a_named_skip(tmp_hub, tmp_path):
    tmp_hub.config["widepipe"]["engines"] = {}
    with _Server() as server:
        url = f"http://127.0.0.1:{server.port}/manifest.mpd"
        item_id = _enqueue(tmp_hub, url, {
            "encryptedInput": str(FIXTURE / "sample-cenc.mp4")})
        item = _wait(tmp_hub, item_id, timeout=10)
        assert item["status"] == "failed"
        assert item["errorClass"] == "engine-missing"
        assert "no widepipe engine" in (item["errorCode"] or "")

    rows = tmp_hub.client.get("/api/jobs").json()
    row = next(entry for entry in rows if entry["itemId"] == item_id)
    assert row["errorClass"] == "engine-missing"
    assert "no widepipe engine" in row["errorCode"]
    # RT-ROUTE: the route is stamped before the wire, so a row that never made a
    # request still says how it would have been fetched. 'engine' is the honest
    # answer for this lane — widepipe_segments.py has no proxy plumbing, so its
    # segment fetcher and the engine both open their own sockets.
    assert row["route"] == "engine"


def test_missing_engine_on_a_dead_link_is_signing_expired(tmp_hub, tmp_path):
    """W3: live rows were labelled engine-missing on URLs that were already
    dead (xhcdn 403 "Key is expired"). The no-engine branch probes the link; a
    401/403/404/410 answer renames the failure to signing-expired. The control
    is test_missing_engine_is_a_named_skip above: a URL the server answers 200
    keeps the engine-missing label."""
    tmp_hub.config["widepipe"]["engines"] = {}
    with _Server() as server:
        # _Server answers 404 for anything that is not /manifest.mpd.
        url = f"http://127.0.0.1:{server.port}/expired.mp4"
        item_id = _enqueue(tmp_hub, url, {})
        item = _wait(tmp_hub, item_id, timeout=10)
        # RT-EXPIRED: the link was dead, so the row is `expired` — re-armable,
        # and the label says the URL died rather than the engine being absent.
        assert item["status"] == "expired", item
        assert item["errorClass"] == "signing-expired"
        assert "link dead before engine" in (item["errorCode"] or "")
        assert "404" in (item["errorCode"] or "")


# Audit 3.4: the audio mux used to take keys[0] regardless of which KID the
# audio representation was encrypted under. The selection lives in
# _audio_key; these pin every branch of it.

def test_audio_key_a_single_key_needs_no_kid_match():
    key, why = _audio_key(
        {"keys": [{"type": "CONTENT", "kid": "aa" * 16, "key": "bb" * 16}]}, "")
    assert (key, why) == ("bb" * 16, "")


def test_audio_key_multi_kid_picks_the_audio_tracks_kid():
    receipt = {"keys": [
        {"kid": "11" * 16, "key": "video-key"},
        {"kid": "22222222-2222-2222-2222-222222222222", "key": "audio-key"}]}
    # The manifest writes a dashed KID; the engine hands back bare hex.
    key, why = _audio_key(receipt, "22222222222222222222222222222222")
    assert (key, why) == ("audio-key", "")


def test_audio_key_a_manifest_kid_no_key_covers_is_a_named_mismatch():
    receipt = {"keys": [{"kid": "11" * 16, "key": "video-key"}]}
    key, why = _audio_key(receipt, "99" * 16)
    assert key is None
    assert "audio-key-mismatch" in why
    assert "99" * 16 in why


def test_audio_key_a_receipt_without_kids_falls_back_to_the_first():
    """A content_keys-only receipt (no --emit-keys) carries nothing to match
    on: the single-key case keeps working, named by its own absence."""
    key, why = _audio_key({"content_keys": ["cc" * 16, "dd" * 16]}, "99" * 16)
    assert (key, why) == ("cc" * 16, "")


def test_audio_key_no_keys_at_all_is_named():
    key, why = _audio_key({}, "")
    assert key is None
    assert "no key" in why


def test_the_lane_selects_the_audio_key_by_kid():
    """The selection is wired: the lane passes the receipt and the track's
    KID, and muxes with the key that came back."""
    from hub.lanes import lane3_widepipe
    source = Path(lane3_widepipe.__file__).read_text(encoding="utf-8")
    assert "_audio_key(receipt, audio_kid)" in source
    assert 'fetched.get("audioKid")' in source
    # The positional pick is gone from the call site (the docstring still
    # names it — that is the receipt of the defect, not the defect).
    assert "audio_path, keys[0]" not in source


def test_choose_lane_routes_plaintext_manifests_to_the_segment_lane():
    # Phase 3: a manifest is stream units, not a file — the segment lane owns
    # it whether or not a CENC engine is configured. The advanced tag stays
    # structural; an untagged non-manifest stays on the plain lane.
    lane2 = _Lane()
    advanced = _Lane()
    widepipe = _Lane()
    assert choose_lane({"url": "https://cdn.test/v/master.m3u8"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is widepipe
    assert choose_lane({"url": "https://cdn.test/v/manifest.mpd"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is widepipe
    assert choose_lane({"url": "https://cdn.test/v/master.m3u8", "lane": "advanced"},
                       lane2=lane2, lane3_advanced=advanced,
                       lane3_widepipe=widepipe) is advanced
    assert choose_lane({"url": "https://cdn.test/v/file.mp4"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is lane2


def test_plaintext_manifest_lands_on_disk_without_an_engine(tmp_hub, tmp_path):
    """Phase 3 end-to-end, no CENC engine in sight: an untagged plaintext HLS
    manifest is fetched as stream units into staged parts and remuxed on disk
    by the configured ffmpeg. The receipt names bytes and a readable file."""
    ts_packet = bytes([0x47]) + bytes(187)
    segment = ts_packet * 2
    fixture = tmp_path / "plain.ts"
    fixture.write_bytes(segment)
    fake = _fake_ffmpeg(tmp_path, fixture)

    class PlainHandler(BaseHTTPRequestHandler):
        def _send(self, body: bytes, ctype: str, status: int = 200):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/master.m3u8":
                return self._send(b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n"
                                  b"media.m3u8\n", "application/vnd.apple.mpegurl")
            if path == "/media.m3u8":
                return self._send(b"#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\n"
                                  b"seg1.ts\n#EXT-X-ENDLIST\n",
                                  "application/vnd.apple.mpegurl")
            if path in ("/seg0.ts", "/seg1.ts"):
                return self._send(segment, "video/mp2t")
            return self._send(b"{}", "application/json", 404)

        def log_message(self, *_args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), PlainHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        tmp_hub.config["widepipe"]["engines"] = {}
        tmp_hub.config["widepipe"]["tools"] = {"ffmpeg": str(fake)}
        item_id = f"item-plain-{time.time_ns()}"
        response = tmp_hub.client.post("/enqueue", json={
            "jobId": f"job-plain-{time.time_ns()}",
            "items": [{
                "itemId": item_id,
                "url": f"http://127.0.0.1:{httpd.server_address[1]}/master.m3u8",
                "namingHint": "plain-demo",
                "metadata": {},
                "laneTag": "server-safe",
            }],
            "downloadRoot": "Downloads",
            "source": "extension",
        })
        assert response.status_code == 200, response.text
        item = _wait(tmp_hub, item_id, timeout=30)
        assert item["status"] == "complete", item
        assert item["executed"] == 1
        assert item["keyCount"] == 0
        final = tmp_hub.disk.final_path(item["finalName"], subdir="Downloads")
        assert final.is_file()
        assert final.read_bytes() == fixture.read_bytes()
        assert item["bytesDone"] == fixture.stat().st_size
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_a_playlist_under_an_extensionless_url_escalates_and_lands_as_mp4(
        tmp_hub, tmp_path):
    """The 2026-12-14 crawl failure, end to end.

    justthegays' CDN answers with https://cdn.gff.network/p/<token> — no
    suffix anywhere, so looks_like_manifest() never fires and dispatch hands
    the URL to the plain lane. That lane wrote the 9 KB–130 KB playlist body
    as the finished film: status "complete", no extension, nothing playable,
    and 41 of these per page. The signed link then expires (curl replay on the
    same token answered 410 "playlist link expired"), so nothing could be
    recovered afterwards.

    The chain this proves: the plain lane sniffs the playlist out of the body,
    escalates instead of completing, the segment lane accepts the item on the
    strength of that sniff (no URL suffix in sight, manifest or segment), and
    the rename gives the finished file the container its own bytes prove.
    """
    ts_packet = bytes([0x47]) + bytes(187)
    segment = ts_packet * 2
    # The remux output this stand-in ffmpeg "writes": an MP4, which is what the
    # sniff at rename time must recognise.
    fixture = tmp_path / "remuxed.mp4"
    fixture.write_bytes(b"\x00\x00\x00 ftypisom" + bytes(2040))
    fake = _fake_ffmpeg(tmp_path, fixture)

    class ExtensionlessOrigin(BaseHTTPRequestHandler):
        """Everything here is a signed token: no .m3u8, no .ts, and the server
        calls the playlist application/octet-stream — a host that does not
        volunteer the answer."""

        def _send(self, body: bytes, ctype: str, status: int = 200):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/p/token":
                return self._send(b"#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nseg0\n"
                                  b"#EXTINF:4,\nseg1\n#EXT-X-ENDLIST\n",
                                  "application/octet-stream")
            if path in ("/p/seg0", "/p/seg1"):
                return self._send(segment, "application/octet-stream")
            return self._send(b"{}", "application/json", 404)

        def log_message(self, *_args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), ExtensionlessOrigin)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        tmp_hub.config["widepipe"]["engines"] = {}
        tmp_hub.config["widepipe"]["tools"] = {"ffmpeg": str(fake)}
        item_id = f"item-ext-{time.time_ns()}"
        response = tmp_hub.client.post("/enqueue", json={
            "jobId": f"job-ext-{time.time_ns()}",
            "items": [{
                "itemId": item_id,
                "url": f"http://127.0.0.1:{httpd.server_address[1]}/p/token",
                "namingHint": "extensionless-demo",
                "metadata": {},
                "laneTag": "server-safe",
            }],
            "downloadRoot": "Downloads",
            "source": "extension",
        })
        assert response.status_code == 200, response.text
        item = _wait(tmp_hub, item_id, timeout=40)
        assert item["status"] == "complete", item
        # Not the playlist text: the remux output, under a name that says what
        # the bytes are.
        assert item["finalName"] == "extensionless-demo.mp4", item["finalName"]
        final = tmp_hub.disk.final_path(item["finalName"], subdir="Downloads")
        assert final.is_file()
        assert final.read_bytes() == fixture.read_bytes()
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_a_quiet_ffmpeg_failure_names_the_exit_code(tmp_hub, tmp_path):
    """A remux that fails without saying anything must still be diagnosable.

    Live failure this pins: `engine-failed: plaintext remux: unknown`. The lane had
    run ffmpeg, ffmpeg had failed, and stderr was empty — so the code named nothing
    and an operator could not tell a nonzero exit from a missing output file. The
    stand-in ffmpeg below exits 3 and writes nothing, with no stderr at all.
    """
    ts_packet = bytes([0x47]) + bytes(187)
    segment = ts_packet * 2
    if __import__("os").name == "nt":
        fake = tmp_path / "silent-ffmpeg.cmd"
        fake.write_text("@echo off\r\nexit /b 3\r\n", encoding="utf-8")
    else:
        fake = tmp_path / "silent-ffmpeg"
        fake.write_text("#!/bin/sh\nexit 3\n", encoding="utf-8")
        fake.chmod(0o755)

    class PlainHandler(BaseHTTPRequestHandler):
        def _send(self, body: bytes, ctype: str, status: int = 200):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/master.m3u8":
                return self._send(b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n"
                                  b"media.m3u8\n", "application/vnd.apple.mpegurl")
            if path == "/media.m3u8":
                return self._send(b"#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\n"
                                  b"seg1.ts\n#EXT-X-ENDLIST\n",
                                  "application/vnd.apple.mpegurl")
            if path in ("/seg0.ts", "/seg1.ts"):
                return self._send(segment, "video/mp2t")
            return self._send(b"{}", "application/json", 404)

        def log_message(self, *_args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), PlainHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        tmp_hub.config["widepipe"]["engines"] = {}
        tmp_hub.config["widepipe"]["tools"] = {"ffmpeg": str(fake)}
        item_id = f"item-silent-{time.time_ns()}"
        response = tmp_hub.client.post("/enqueue", json={
            "jobId": f"job-silent-{time.time_ns()}",
            "items": [{
                "itemId": item_id,
                "url": f"http://127.0.0.1:{httpd.server_address[1]}/master.m3u8",
                "namingHint": "silent-remux",
                "metadata": {},
                "laneTag": "server-safe",
            }],
            "downloadRoot": "Downloads",
            "source": "extension",
        })
        assert response.status_code == 200, response.text
        item = _wait(tmp_hub, item_id, timeout=30)
        assert item["status"] == "failed", item
        code = item.get("errorCode") or ""
        assert code.startswith("plaintext remux: "), item
        assert "unknown" not in code, item
        assert "exit 3" in code, item
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_the_engine_childs_own_request_replaces_the_one_it_escalated_with(
        tmp_hub, tmp_path):
    """RT-STAMPLANE: `request` means "the request the lane actually sent"
    (db.py:1000), and an engine row was the one row it never described.

    Measured 2026-12-16 on the live table: of 129 widepipe rows, 64 carry a
    request — and 64 is exactly the count of rows stamped route='engine', so the
    stamp is lane 2's, left behind when the item escalated, not widepipe's. The
    engine rows therefore read `{"Range": "bytes=0-", ...}` while their child was
    handed UA/Referer/Cookie and NO open Range, so the one lane with no
    `stamp_request` call was the one lane whose row could not be replayed.

    Control first: the stale shape is put on the row and read back before the
    lane runs, so a passing assertion below cannot mean the seed never landed.
    """
    from hub.lanes.lane2_direct import BROWSER_UA

    def request_of(item):
        # get_item decodes the column; /api/jobs answers it lean and lets the
        # console parse (console.js:341). Accept both so the arm cannot fail on
        # a shape that is not the thing under test.
        raw = item.get("request")
        if isinstance(raw, str):
            return json.loads(raw) if raw else {}
        return dict(raw or {})

    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))
    # The pool would race the seed, so this arm drives the lane the way a
    # restarted hub would: row on disk, stamp written, then the lane runs.
    tmp_hub.app.state.worker_stop.set()
    with _Server() as server:
        url = f"http://127.0.0.1:{server.port}/manifest.mpd"
        item_id = _enqueue(tmp_hub, url, {
            "encryptedInput": str(FIXTURE / "sample-cenc.mp4")})
        tmp_hub.db.update_item(
            item_id, referer="https://page.test/watch/x",
            headers={"X-Test": "yes"},
            request=json.dumps({"Range": "bytes=0-",
                                "User-Agent": "Mozilla/5.0 (Windows NT 10.0)"}))
        seeded = request_of(tmp_hub.db.get_item(item_id))
        assert seeded.get("Range") == "bytes=0-", seeded   # CONTROL

        lane = tmp_hub.app.state.lanes["lane3_widepipe"]
        result = lane.fetch_item(tmp_hub.db.get_item(item_id))
        assert "error" not in result, result

        sent = request_of(tmp_hub.db.get_item(item_id))
        # The child got no open Range, so neither does its row.
        assert "Range" not in sent, sent
        assert sent["Referer"] == "https://page.test/watch/x", sent
        assert sent["User-Agent"] == BROWSER_UA, sent
        # M-116: an item-supplied header rides last into the CLI, and only the
        # child's own list carries it — a borrowed browser-header stamp never
        # could, which is what makes this arm discriminating rather than merely
        # shape-checking.
        assert sent.get("X-Test") == "yes", sent
