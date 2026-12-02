"""Lane-3 advanced — yt-dlp subprocess, degrade flag, and the worker's lane pick."""

import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from hub.binaries import probe_binaries
from hub.lanes import Lane3Advanced
from hub.jobs import JobManager


class DirectOrigin(BaseHTTPRequestHandler):
    """Serves a fixed body as a direct media file."""

    body = b""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.fixture
def origin_server():
    holder = {}

    def start(handler_cls, body):
        class H(handler_cls):
            pass

        H.body = body
        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        holder["server"] = server
        holder["thread"] = threading.Thread(target=server.serve_forever, daemon=True)
        holder["thread"].start()
        return f"http://127.0.0.1:{server.server_address[1]}/video.mp4"

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _enqueue(tmp_hub, url, item_id="item-lane3", lane_tag="advanced"):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{
            "itemId": item_id,
            "url": url,
            "namingHint": "test-video",
            "laneTag": lane_tag,
            "priority": 50,
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert r.status_code == 200


def _wait_for_settled(tmp_hub, item_id, timeout=60):
    """The hub worker runs concurrently with the test's own fetch, so disk
    assertions wait until the item reaches a terminal state."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        status = (tmp_hub.db.get_item(item_id) or {}).get("status")
        if status in ("complete", "failed", "cancelled"):
            return status
        time.sleep(0.25)
    return None


def _landed(tmp_hub, item):
    """Bytes on disk — .part while in flight, final once the hub renamed it."""
    part = tmp_hub.disk.part_path(item["finalName"], "Downloads")
    if part.exists():
        return part.stat().st_size
    return tmp_hub.disk.final_path(item["finalName"], "Downloads").stat().st_size


def test_lane3_subprocess_writes_part(tmp_hub, pair_token, origin_server):
    """advanced item + yt-dlp on PATH → the subprocess fills the hub's .part."""
    if not probe_binaries().get("yt-dlp"):
        pytest.skip("lane 3 needs yt-dlp on PATH")

    body = b"z" * (2 * 1024 * 1024)
    url = origin_server(DirectOrigin, body)
    _enqueue(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    item = tmp_hub.db.get_item("item-lane3")

    result = lane3.fetch_item(item)

    assert result["degraded"] is False
    assert result["bytesDone"] == len(body)
    assert _wait_for_settled(tmp_hub, "item-lane3") == "complete"
    assert _landed(tmp_hub, item) == len(body)


def test_lane3_degrades_without_yt_dlp(tmp_hub, pair_token, monkeypatch):
    """No yt-dlp on PATH → degrade status, no download attempted."""
    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {})

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    assert lane3.available() is False

    _enqueue(tmp_hub, "https://lane3.invalid/video.mp4")

    result = lane3.fetch_item(tmp_hub.db.get_item("item-lane3"))

    assert result["degraded"] is True
    assert result["reason"] == "yt-dlp not found on PATH"
    assert "bytesDone" not in result


def test_advanced_item_routes_to_lane3(tmp_hub, pair_token, origin_server, monkeypatch):
    """The worker pool picks lane 3 for an advanced item, not lane 2."""
    if not probe_binaries().get("yt-dlp"):
        pytest.skip("lane 3 needs yt-dlp on PATH")

    calls = []
    original = Lane3Advanced.fetch_item

    def witness(self, item, on_progress=None):
        calls.append(item["itemId"])
        return original(self, item, on_progress=on_progress)

    monkeypatch.setattr(Lane3Advanced, "fetch_item", witness)

    body = b"w" * 4096
    url = origin_server(DirectOrigin, body)
    _enqueue(tmp_hub, url, item_id="item-lane3-route")

    assert _wait_for_settled(tmp_hub, "item-lane3-route") == "complete"
    assert calls == ["item-lane3-route"], "advanced item never reached lane 3"
    assert _landed(tmp_hub, tmp_hub.db.get_item("item-lane3-route")) == len(body)
