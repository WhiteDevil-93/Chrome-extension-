"""Lane-2 Range-reject failover — mock origin that rejects Range."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


class RangeRejectingOrigin(BaseHTTPRequestHandler):
    """Always returns 200 with the FULL body, ignoring Range."""

    body = b""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


class RangeHonoringOrigin(BaseHTTPRequestHandler):
    body = b""

    def do_GET(self):
        range_header = self.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            start = int(range_header.split("=", 1)[1].split("-", 1)[0])
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(self.body) - 1}/{len(self.body)}")
            self.send_header("Content-Length", str(len(self.body) - start))
            self.end_headers()
            self.wfile.write(self.body[start:])
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.fixture
def origin_server():
    """Start an origin server on an ephemeral port; returns a start fn."""
    holder = {}

    def start(handler_cls, body):
        class H(handler_cls):
            pass

        H.body = body
        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        holder["server"] = server
        holder["thread"] = threading.Thread(target=server.serve_forever, daemon=True)
        holder["thread"].start()
        port = server.server_address[1]
        return f"http://127.0.0.1:{port}/video.mp4"

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _enqueue_lane2(tmp_hub, url):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-lane2",
        "items": [{
            "itemId": "item-lane2",
            "url": url,
            "namingHint": "test-video",
            "laneTag": "server-safe",
            "priority": 50,
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert r.status_code == 200


def _setup_partial(tmp_hub, acked_bytes, marker):
    """Simulate a partial download — acked chunks + .part on disk."""
    item = tmp_hub.db.get_item("item-lane2")
    n = (acked_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    acked = []
    for i in range(n):
        start = i * 1024 * 1024
        end = min(start + 1024 * 1024, acked_bytes)
        acked.append({"index": i, "byteLength": end - start})
    tmp_hub.db.update_item("item-lane2", ackedChunks=acked, bytesDone=acked_bytes)
    for a in acked:
        tmp_hub.disk.write_chunk(item["finalName"], a["index"], marker * a["byteLength"], subdir="Downloads")
    return tmp_hub.db.get_item("item-lane2")


def test_range_reject_falls_back_to_part2(tmp_hub, pair_token, origin_server):
    """Origin that rejects Range → full re-fetch to .part2 → atomic swap."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = b"x" * (3 * 1024 * 1024 + 7)
    url = origin_server(RangeRejectingOrigin, body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    # partial: 1 MiB acked
    item = _setup_partial(tmp_hub, 1024 * 1024, b"x")

    result = lane2.fetch_item(item)

    assert result["rangeRejected"] is True
    assert result["bytesDone"] == len(body)

    final_name = item["finalName"]
    part = tmp_hub.disk.part_path(final_name, "Downloads")
    assert part.exists()
    assert part.stat().st_size == len(body)


def test_range_honor_resumes_from_offset(tmp_hub, pair_token, origin_server):
    """Origin that honors Range → resume from acked offset."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = b"y" * (2 * 1024 * 1024)
    url = origin_server(RangeHonoringOrigin, body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    # partial: 1 MiB acked
    item = _setup_partial(tmp_hub, 1024 * 1024, b"y")

    result = lane2.fetch_item(item)

    assert result["rangeRejected"] is False
    assert result["bytesDone"] == len(body)

    part = tmp_hub.disk.part_path(item["finalName"], "Downloads")
    assert part.stat().st_size == len(body)


class MarkupUnderMediaName(BaseHTTPRequestHandler):
    """The session wall: a tiny HTML body under a media URL."""

    body = b"<div class='err box_link'>Access error</div>"

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=UTF-8")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def test_tiny_markup_under_a_media_url_fails_instead_of_completing(tmp_hub, pair_token, origin_server):
    """The field failure: the hub completed a 44-byte 'Access error' page as
    a .mp4. A tiny body opening with '<' must fail the item with a named code."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    url = origin_server(MarkupUnderMediaName, MarkupUnderMediaName.body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result.get("error") == "hub-internal"
    assert "not-a-file" in result["code"]


def test_a_real_small_video_still_completes(tmp_hub, pair_token, origin_server):
    """The guard must not eat small real files: binary bodies pass through."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = bytes(range(256)) * 40  # 10 KiB of binary, well under the cap
    url = origin_server(RangeHonoringOrigin, body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert "error" not in result
    assert result["bytesDone"] == len(body)


def test_a_tls_gate_cut_connection_gets_the_impersonating_lane(monkeypatch):
    """The Aylo stack kills bare clients at the TCP/TLS level — no 403, a dead
    socket. lane2 must answer that with a Chrome handshake, not a failed item."""
    from hub.lanes import lane2_direct

    calls = []

    def dead_socket(*a, **k):
        raise lane2_direct.requests.exceptions.ConnectionError("cut at the door")

    class FakeResp:
        status_code = 200
        headers = {}
        def close(self):
            pass

    def impersonate(url, headers, proxies, timeout):
        calls.append((url, headers))
        return FakeResp()

    monkeypatch.setattr(lane2_direct.requests, "get", dead_socket)
    monkeypatch.setattr(lane2_direct, "_impersonating_get", impersonate)
    resp = lane2_direct._confined_get("https://www.pornhub.com/x.mp4", {}, None, 10)
    assert resp.status_code == 200
    assert calls and calls[0][0] == "https://www.pornhub.com/x.mp4"


def test_without_curl_cffi_the_gate_error_propagates_by_name(monkeypatch):
    from hub.lanes import lane2_direct

    monkeypatch.setattr(lane2_direct.requests, "get",
                        lambda *a, **k: (_ for _ in ()).throw(
                            lane2_direct.requests.exceptions.ConnectionError("cut")))

    def missing_curl_cffi(*a, **k):
        raise ImportError("No module named 'curl_cffi'")

    monkeypatch.setattr(lane2_direct, "_impersonating_get", missing_curl_cffi)
    with pytest.raises(ImportError):
        lane2_direct._confined_get("https://www.pornhub.com/x.mp4", {}, None, 10)


def test_the_dressed_ua_is_a_real_browser_not_a_scanner_signature():
    from hub.lanes import lane2_direct

    assert "Chrome/" in lane2_direct.BROWSER_UA
    assert "Windows NT" in lane2_direct.BROWSER_UA
