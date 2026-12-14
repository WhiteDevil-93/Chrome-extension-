"""End-to-end: the front door's two lanes, from one fake page to two files.

The Jest suite (tests/stream-sentinel-e2e.test.js) proves the extension side:
a fake page's two streams are detected, listed, and one click each sends them
to the hub with the right lane tag. This file proves the other half: what the
hub does with those two enqueues. The normal .mp4 lands through lane 2 (a
plain direct fetch); the DRM manifest lands through lane 3-widepipe, keys
acquired from the licence server and the CENC fixture decrypted on the way to
disk. Both files must exist — one regular, one decrypted.

The fake page is a real HTTP server on loopback: /watch (the page), /clip.mp4
(the regular video), /manifest.mpd + /licence + /segment/0.m4s (the DRM side).
The DRM item rides the same fixture the lane-3 suite uses: the engine takes
the encrypted input from metadata.encryptedInput, spends one licence call, and
the landed file's mdat must equal the clear fixture's.
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from hub.app import choose_lane
from hub.db import TERMINAL_STATUSES

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "cenc"
KID = "00112233-4455-6677-8899-aabbccddeeff"
KEY_B64 = "ABEiM0RVZneImaq7zN3u_w"

# The regular video's bytes: whatever lane 2 fetches must land verbatim.
CLIP_BODY = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42front-door-clip" * 64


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


class _FakePage(ThreadingHTTPServer):
    """One loopback server playing the fake page's whole traffic."""

    daemon_threads = True

    def __init__(self):
        outer = self
        self.licence_hits = 0
        self.clip_hits = 0
        self.manifest_hits = 0

        class Handler(BaseHTTPRequestHandler):
            def _send(self, status, body, ctype):
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                path = self.path.split("?")[0]
                if path == "/watch":
                    return self._send(200, b"<html><body>front door</body></html>",
                                      "text/html")
                if path == "/clip.mp4":
                    outer.clip_hits += 1
                    return self._send(200, CLIP_BODY, "video/mp4")
                if path == "/manifest.mpd":
                    outer.manifest_hits += 1
                    body = f"""<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013"
     xmlns:clearkey="http://dashif.org/guidelines/clearKey" type="static">
  <Period><AdaptationSet>
    <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"
      value="cenc" cenc:default_KID="{KID}" />
    <ContentProtection schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b">
      <clearkey:Laurl>http://127.0.0.1:{outer.server_address[1]}/licence</clearkey:Laurl>
    </ContentProtection>
    <Representation id="v" bandwidth="1000">
      <BaseURL>http://127.0.0.1:{outer.server_address[1]}/segment/0.m4s</BaseURL>
    </Representation>
  </AdaptationSet></Period>
</MPD>""".encode()
                    return self._send(200, body, "application/dash+xml")
                return self._send(404, b"{}", "application/json")

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                if self.path.split("?")[0] != "/licence":
                    return self._send(404, b'{"error":"no such endpoint"}',
                                      "application/json")
                outer.licence_hits += 1
                body = json.dumps({"keys": [{"kty": "oct", "k": KEY_B64, "kid": KEY_B64}],
                                   "type": "temporary"}).encode()
                return self._send(200, body, "application/json")

            def log_message(self, *args):
                pass

        super().__init__(("127.0.0.1", 0), Handler)

    @property
    def port(self):
        return self.server_address[1]

    def __enter__(self):
        thread = threading.Thread(target=self.serve_forever, daemon=True)
        thread.start()
        self._thread = thread
        return self

    def __exit__(self, *_exc):
        self.shutdown()
        self.server_close()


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


def _enqueue(tmp_hub, url: str, lane_tag: str, naming_hint: str,
             page_url: str, metadata: dict | None = None) -> str:
    """One click's worth of work: exactly what hubEnqueue POSTs for the item."""
    item_id = f"item-fd-{time.time_ns()}"
    payload = {
        "jobId": f"job-fd-{time.time_ns()}",
        "items": [{
            "itemId": item_id,
            "url": url,
            "namingHint": naming_hint,
            "referer": page_url,
            "pageUrl": page_url,
            "laneTag": lane_tag,
            "metadata": metadata or {},
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    }
    response = tmp_hub.client.post("/enqueue", json=payload)
    assert response.status_code == 200, response.text
    return item_id


def _wait(tmp_hub, item_id: str, timeout: float = 90.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        item = tmp_hub.db.get_item(item_id)
        # The store's terminal set, so an `expired` row (RT-EXPIRED) settles
        # instead of burning the whole timeout.
        if item and item.get("status") in TERMINAL_STATUSES:
            return item
        time.sleep(0.1)
    raise AssertionError(f"item {item_id} did not settle in {timeout}s")


def test_lane_pick_matches_the_extension_tags():
    """The lane tags the extension computes are the lanes the hub picks."""
    lane2 = object()
    advanced = object()
    widepipe = object()
    assert choose_lane({"lane": "server-safe"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is lane2
    assert choose_lane({"lane": "widepipe"}, lane2=lane2,
                       lane3_advanced=advanced, lane3_widepipe=widepipe) is widepipe


def test_front_door_two_clicks_two_files(tmp_hub, tmp_path):
    """Fake page, two videos, one click each: regular via lane 2, DRM via lane 3.

    Both files must exist on disk at the end — the regular one byte-for-byte
    what the page served, the DRM one decrypted (its mdat equal to the clear
    fixture's), with exactly one licence call spent.
    """
    engine = tmp_hub.config["widepipe"]["engines"]["127.0.0.1"]
    engine["targets"] = str(_targets(tmp_path))

    with _FakePage() as page:
        base = f"http://127.0.0.1:{page.port}"
        page_url = f"{base}/watch"

        # Click 1: the plain .mp4 — server-safe, lane 2.
        regular_id = _enqueue(tmp_hub, f"{base}/clip.mp4", "server-safe",
                              "Watch Page", page_url)
        # Click 2: the DRM manifest — widepipe lane, decrypted on landing.
        drm_id = _enqueue(tmp_hub, f"{base}/manifest.mpd", "widepipe",
                          "Watch Page", page_url,
                          {"encryptedInput": str(FIXTURE / "sample-cenc.mp4"),
                           "drmCandidate": True})

        regular = _wait(tmp_hub, regular_id)
        drm = _wait(tmp_hub, drm_id)

        assert regular["status"] == "complete", regular
        assert drm["status"] == "complete", drm

        # The regular file: what the page served, verbatim.
        regular_final = tmp_hub.disk.final_path(regular["finalName"], subdir="Downloads")
        assert regular_final.is_file()
        assert regular_final.read_bytes() == CLIP_BODY

        # The DRM file: decrypted — its mdat equals the clear fixture's.
        drm_final = tmp_hub.disk.final_path(drm["finalName"], subdir="Downloads")
        assert drm_final.is_file()
        assert _mdat(drm_final) == _mdat(FIXTURE / "sample-clear.mp4")
        assert drm["executed"] == 1
        assert drm["keyCount"] == 1

        # The fake page saw exactly the traffic the two clicks imply.
        assert page.clip_hits >= 1
        assert page.manifest_hits >= 1
        assert page.licence_hits == 1

        # And the job rows tell the same story the extension's badge would.
        rows = tmp_hub.client.get("/api/jobs").json()
        by_item = {entry["itemId"]: entry for entry in rows}
        assert by_item[regular_id]["status"] == "complete"
        assert by_item[drm_id]["status"] == "complete"
        assert by_item[drm_id]["executed"] is True
        assert by_item[drm_id]["keyCount"] == 1
