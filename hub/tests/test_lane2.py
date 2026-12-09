"""Lane-2 Range-reject failover — mock origin that rejects Range."""

import threading
import time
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


def _enqueue_lane2(tmp_hub, url, proxy=None):
    # The pool thread processes queued items in the background; these tests
    # drive the lane directly, so stop it before the POST - a pool pass racing
    # the direct call races the db assertions (and prints teardown noise).
    tmp_hub.app.state.worker_stop.set()
    item = {
        "itemId": "item-lane2",
        "url": url,
        "namingHint": "test-video",
        "laneTag": "server-safe",
        "priority": 50,
    }
    if proxy:
        item["proxy"] = proxy
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-lane2",
        "items": [item],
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


class CuttingOrigin(BaseHTTPRequestHandler):
    """Announces the full body, writes the first `cut_at` bytes of a Range-less
    response, then hangs up — the field shape of the 2026-12-06 hub log
    (IncompleteRead: 48 MB of a 305 MB body). A Range request it honors serves
    the remainder whole; `honor_range = False` ignores Range like the CDNs that
    cut every attempt at the same offset."""

    body = b""
    cut_at = 0
    honor_range = True
    seen_ranges = None

    def do_GET(self):
        type(self).seen_ranges.append(self.headers.get("Range"))
        rng = self.headers.get("Range")
        if self.honor_range and rng and rng.startswith("bytes="):
            start = int(rng.split("=", 1)[1].split("-", 1)[0])
            payload = self.body[start:]
            self.send_response(206)
            self.send_header("Content-Range",
                             f"bytes {start}-{len(self.body) - 1}/{len(self.body)}")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            try:
                self.wfile.write(payload)
            except Exception:
                pass
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(self.body[: self.cut_at])
            self.wfile.flush()
        except Exception:
            pass
        self.close_connection = True

    def log_message(self, *args):
        pass


def test_a_mid_stream_cut_resumes_with_range(tmp_hub, pair_token, origin_server, monkeypatch):
    """The stall fix: a body cut at 1 MiB of 2 MiB must not fail the item —
    the lane records what landed, re-GETs with Range from that offset, and
    completes the file."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct, lane2_direct

    monkeypatch.setattr(lane2_direct, "LANE2_STREAM_BACKOFF_S", 0)
    body = b"z" * (2 * 1024 * 1024)
    cut = len(body) // 2

    class Origin(CuttingOrigin):
        seen_ranges = []

    url = origin_server(Origin, body)
    Origin.cut_at = cut
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert "error" not in result
    assert result["bytesDone"] == len(body)
    part = tmp_hub.disk.part_path(tmp_hub.db.get_item("item-lane2")["finalName"], "Downloads")
    assert part.stat().st_size == len(body)
    assert part.read_bytes() == body
    assert Origin.seen_ranges == [None, f"bytes={cut}-"]


def test_a_dead_proxy_falls_through_to_the_direct_hop(tmp_hub, pair_token, origin_server):
    """A SOCKS refusal used to kill the item at the connect gate. The direct
    hop must get its turn: the file lands, recorded as proxyBypassed."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = b"w" * 64 * 1024
    url = origin_server(RangeHonoringOrigin, body)
    # Port 9 (discard) on loopback: nothing listens, connect refused at once.
    _enqueue_lane2(tmp_hub, url, proxy="socks5h://127.0.0.1:9")

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert "error" not in result
    assert result["bytesDone"] == len(body)
    assert tmp_hub.db.get_item("item-lane2")["proxyBypassed"] == 1


def test_a_consistently_cutting_origin_fails_the_item_by_name(
        tmp_hub, pair_token, origin_server, monkeypatch):
    """Retry is bounded: an origin that ignores Range and cuts every full
    response at the same offset exhausts the attempts and names the failure —
    it does not spin."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct, lane2_direct

    monkeypatch.setattr(lane2_direct, "LANE2_STREAM_BACKOFF_S", 0)
    body = b"v" * (2 * 1024 * 1024)

    class Origin(CuttingOrigin):
        honor_range = False
        seen_ranges = []

    Origin.cut_at = len(body) // 4
    url = origin_server(Origin, body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result["error"] == "hub-offline"
    assert result["code"].startswith("stream-broken:")
    assert len(Origin.seen_ranges) == lane2_direct.LANE2_STREAM_ATTEMPTS


def test_progress_events_carry_the_declared_total(tmp_hub, pair_token, origin_server):
    """The hub's progress event must carry bytesTotal: the extension's
    determinate bar reads exactly that field, and without it every hub
    download renders indeterminate even when the total is known."""
    body = bytes(range(256)) * 40  # 10 KiB
    url = origin_server(RangeHonoringOrigin, body)
    queue = tmp_hub.telemetry.subscribe()
    item_id = f"item-prog-{time.time_ns()}"
    try:
        r = tmp_hub.client.post("/enqueue", json={
            "jobId": f"job-prog-{time.time_ns()}",
            "items": [{"itemId": item_id, "url": url,
                       "namingHint": "test-video", "laneTag": "server-safe",
                       "priority": 50, "totalBytes": len(body)}],
            "downloadRoot": "Downloads", "source": "extension",
        })
        assert r.status_code == 200, r.text
        deadline = time.time() + 30
        item = None
        while time.time() < deadline:
            item = tmp_hub.db.get_item(item_id)
            if item and item.get("status") in ("complete", "failed"):
                break
            time.sleep(0.1)
        assert item and item["status"] == "complete", item
    finally:
        tmp_hub.telemetry.unsubscribe(queue)
    events = []
    while not queue.empty():
        events.append(queue.get_nowait())
    progress = [e for e in events
                if e.get("type") == "progress" and e.get("itemId") == item_id]
    assert progress, f"no progress events for {item_id}: {[e.get('type') for e in events]}"
    assert all(e.get("bytesTotal") == len(body) for e in progress)
