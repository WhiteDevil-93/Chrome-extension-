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

    assert result.get("error") == "auth-wall", result
    assert "not-a-file" in result["code"]


class BigMarkupUnderMediaName(BaseHTTPRequestHandler):
    """The 2026-12-14 shape: a whole HTML page under a media URL, past the old
    16 KB ceiling, and the server says so in Content-Type."""

    body = (b"<!doctype html><html lang=\"en\"><head><title>Playlists</title></head>"
            b"<body>" + b"x" * 40000 + b"</body></html>")

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=UTF-8")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def test_large_markup_body_fails_when_the_server_declares_html(tmp_hub, pair_token, origin_server):
    """The ceiling WAS the defect. justthegays answered a media-shaped URL with
    479,972 bytes of HTML and the hub filed it as `complete`, writing an
    extensionless item-1797239581856 the operator read as "nothing happened".
    A body the server calls text/html is markup at any size."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    assert len(BigMarkupUnderMediaName.body) > 16 * 1024, "must clear the old ceiling"
    url = origin_server(BigMarkupUnderMediaName, BigMarkupUnderMediaName.body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result.get("error") == "auth-wall", result
    assert "not-a-file" in result["code"]


class BigOctetStreamStartingWithLt(BaseHTTPRequestHandler):
    """Counter-control: a big body that opens with '<' but is NOT declared as
    markup still completes — the guard cannot eat every byte that starts with
    a less-than sign (SVG art, or a server that lies the other way)."""

    body = b"<binary-ish container" + b"y" * 40000

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def test_large_body_not_declared_markup_still_completes(tmp_hub, pair_token, origin_server):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    url = origin_server(BigOctetStreamStartingWithLt, BigOctetStreamStartingWithLt.body)
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert "error" not in result
    assert result["bytesDone"] == len(BigOctetStreamStartingWithLt.body)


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
        # RT-RANGE0: an OPEN range is the lane asking for the size, not asking
        # for a remainder, and an origin that answers 206 can still cut the body
        # (every 2026-12-15 gff reset happened mid-206). So `bytes=0-` takes the
        # cutting branch like a Range-less request used to, and this test keeps
        # exercising a real mid-stream resume instead of quietly vanishing.
        if self.honor_range and rng and rng.startswith("bytes=") and rng != "bytes=0-":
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
    assert Origin.seen_ranges == ["bytes=0-", f"bytes={cut}-"]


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


class PlaylistUnderExtensionlessUrl(BaseHTTPRequestHandler):
    """The 2026-12-14 crawl shape: a signed CDN link with no suffix at all
    (https://cdn.gff.network/p/<86-char token>) serving an HLS playlist.
    looks_like_manifest() is URL-suffix-only, so dispatch sent 41 of these to
    the plain lane, which filed the playlist as the film: complete,
    extensionless, 9 KB-130 KB, and unopenable."""

    body = (b"#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n"
            b"#EXTINF:10.000,\nseg-0.ts\n#EXT-X-ENDLIST\n")

    def do_GET(self):
        self.send_response(200)
        if getattr(self, "declare", True):
            self.send_header("Content-Type", "application/vnd.apple.mpegurl")
        else:
            self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def _extensionless(url):
    """The field URL carries no suffix; the test origin's /video.mp4 must shed
    its own or the test proves nothing about the shape that broke."""
    return url.rsplit(".", 1)[0]


def test_a_playlist_under_an_extensionless_url_escalates_to_the_segment_lane(
        tmp_hub, pair_token, origin_server):
    """Positive control for the escalation: the plain lane must refuse to call
    a playlist body a file, and must say who owns it."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct
    from hub.lanes.lane2_direct import ESCALATE_MANIFEST

    url = _extensionless(origin_server(PlaylistUnderExtensionlessUrl,
                                       PlaylistUnderExtensionlessUrl.body))
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)
    item = tmp_hub.db.get_item("item-lane2")

    result = lane2.fetch_item(item)

    assert result.get("escalate") == ESCALATE_MANIFEST, result
    assert "playlist body" in result["code"]
    # The playlist bytes were never the deliverable; the segment lane starts
    # from an empty .part, not a body it would have to disbelieve.
    assert not tmp_hub.disk.part_path(item["finalName"], "Downloads").exists()


def test_a_playlist_is_recognised_by_its_first_line_when_the_server_lies(
        tmp_hub, pair_token, origin_server):
    """Counter-control: declared content-type is one signal, not the only one.
    A host that calls the playlist octet-stream still must not complete as a
    file, or the fix only holds for honest servers."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct
    from hub.lanes.lane2_direct import ESCALATE_MANIFEST

    class UndeclaredPlaylist(PlaylistUnderExtensionlessUrl):
        declare = False

    url = _extensionless(origin_server(UndeclaredPlaylist,
                                       PlaylistUnderExtensionlessUrl.body))
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result.get("escalate") == ESCALATE_MANIFEST, result


def test_a_small_mp4_under_an_extensionless_url_still_completes(
        tmp_hub, pair_token, origin_server):
    """The escalation must not eat real media that happens to sit on a suffix
    -less URL: an ftyp body completes on the plain lane."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = b"\x00\x00\x00 ftypisom" + b"\x00" * 4096

    class SmallMp4(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    url = _extensionless(origin_server(SmallMp4, body))
    _enqueue_lane2(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert "escalate" not in result, result
    assert result["bytesDone"] == len(body)


# --- RT-TOTAL: the lane learns the size from the origin, not from the client ---

class _FakeResponse:
    """The two attributes _declared_total reads, and nothing else."""

    def __init__(self, status, headers):
        self.status_code = status
        self.headers = headers


def test_declared_total_reads_the_origin_and_refuses_to_invent_one():
    from hub.lanes import lane2_direct as lane2

    # Content-Range is authoritative and beats a 206's range-scoped length
    assert lane2._declared_total(_FakeResponse(
        206, {"Content-Range": "bytes 700-999/1552", "Content-Length": "300"})) == 1552
    # a plain 200 declares the whole body
    assert lane2._declared_total(_FakeResponse(200, {"Content-Length": "1552"})) == 1552
    # a 206 with no Content-Range must NOT record the range length as the file
    assert lane2._declared_total(_FakeResponse(206, {"Content-Length": "300"})) == 0
    # chunked declares nothing
    assert lane2._declared_total(_FakeResponse(200, {"Transfer-Encoding": "chunked"})) == 0
    # the 416 shape still names the total — there the star is the range
    assert lane2._declared_total(_FakeResponse(416, {"Content-Range": "bytes */1552"})) == 1552
    # a total of star declares nothing
    assert lane2._declared_total(_FakeResponse(206, {"Content-Range": "bytes 0-0/*"})) == 0
    # a 410 error page is 22 bytes, not a 22-byte film
    assert lane2._declared_total(_FakeResponse(
        410, {"Content-Length": "22", "Content-Type": "text/plain"})) == 0
    assert lane2._declared_total(None) == 0


def test_the_lane_records_the_size_the_origin_declared(tmp_hub, pair_token, origin_server):
    """No totalBytes came from the client — the minted link had no known size,
    which is the shape that rendered '691.9 MB / 0 B' for 658 of 710 rows."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = bytes(range(256)) * 40  # 10 KiB
    url = origin_server(RangeHonoringOrigin, body)
    _enqueue_lane2(tmp_hub, url)
    assert tmp_hub.db.get_item("item-lane2")["bytesTotal"] is None

    lane2 = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry),
                        tmp_hub.telemetry)
    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result["bytesDone"] == len(body)
    assert tmp_hub.db.get_item("item-lane2")["bytesTotal"] == len(body)


class ChunkedOriginWithoutLength(BaseHTTPRequestHandler):
    """The other honest shape: an origin that streams and says nothing about
    size (no Content-Length, chunked framing)."""

    body = b""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for i in range(0, len(self.body), 2048):
            part = self.body[i:i + 2048]
            self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
        self.wfile.write(b"0\r\n\r\n")

    def log_message(self, *args):
        pass


def test_a_silent_origin_leaves_the_total_unknown_rather_than_zero(
        tmp_hub, pair_token, origin_server):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    body = b"y" * 5000
    url = origin_server(ChunkedOriginWithoutLength, body)
    _enqueue_lane2(tmp_hub, url)

    lane2 = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry),
                        tmp_hub.telemetry)
    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result["bytesDone"] == len(body)
    assert not tmp_hub.db.get_item("item-lane2")["bytesTotal"]



class PageMarkupNoStream(BaseHTTPRequestHandler):
    """The 2026-12-16 shape: the URL is a page and the page names no stream.

    Live corpus, all seven rows: `.../inc/nativelive15.html?wm=...`,
    `justthegays.tv/embed/<slug>` (four rows — one page and its three retries),
    a namecoin-style `.onion` fetched at its root, and `justthegays.tv/playlists`.
    Every one was filed as `auth-wall` and told to retry from the page tab.
    """

    body = (b'<!doctype html><html lang="en"><head><title>JustTheGays Embed'
            b'</title></head><body><div id="player" data-src=""></div>'
            b"</body></html>")
    hits = 0

    def do_GET(self):
        PageMarkupNoStream.hits += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=UTF-8")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def test_a_page_that_names_no_stream_is_not_blamed_on_the_session(
        tmp_hub, pair_token, origin_server):
    """RT-NOTAFILE: the lane already called this URL a page; the verdict must agree.

    Control is the test above: markup under `/video.mp4` stays `auth-wall` with the
    session-gated wording. Here the same markup lands under a page-shaped URL, the
    scrape branch runs (two requests, asserted below), finds no stream, and the row
    must not be told a cookie is the missing thing.
    """
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct
    from hub.lanes.lane2_direct import NOT_A_FILE_CODE, NOT_A_FILE_SCRAPE_CODE

    PageMarkupNoStream.hits = 0
    media_url = origin_server(PageMarkupNoStream, PageMarkupNoStream.body)
    page_url = media_url.replace("/video.mp4", "/embed/blain-summers-and-hunter")
    assert page_url != media_url, "fixture URL changed shape"
    _enqueue_lane2(tmp_hub, page_url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)
    result = lane2.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result.get("error") == "not-a-file", result
    assert result["code"] == NOT_A_FILE_SCRAPE_CODE, result
    assert "session-gated" not in result["code"], result
    assert NOT_A_FILE_CODE != NOT_A_FILE_SCRAPE_CODE
    # The scrape is what makes the verdict provable: the page was fetched once for
    # a stream and once as the body, so the lane cannot claim a wall it never tested.
    assert PageMarkupNoStream.hits >= 2, PageMarkupNoStream.hits


def test_page_shape_is_read_off_the_path_not_the_raw_url():
    """RT-NOTAFILE: the hinge is the lane's own page/stream split, in one place.

    Every URL below is verbatim from hub.db. A signed CDN URL ends in a query
    string and a fragment can carry base64, so only the path is authoritative.
    """
    from hub.lanes.lane2_direct import _markup_verdict, path_is_media

    pages = [
        "https://cluster.aaaconnect.info/inc/nativelive15.html?wm=X7hVR&gender=f",
        "http://bitcc24twqhkzkqhjs6kwvsxkrvkxlvb46cm45ff67dyxnp3fkr6xqqd.onion",
        "https://justthegays.tv/playlists",
        "https://justthegays.tv/embed/blain-summers-and-hunter-maverik-suck",
        "http://x-images3.bangbros.com/bangbrosnetwork/v4b/play-hover.png",
        "https://faphouse.com/shorts/muscle-bubble-ass-latin-0LxGjp#dmlkZW9zSWQ",
    ]
    assert [path_is_media(u) for u in pages] == [False] * len(pages), pages
    media = [
        "https://cdn.gff.network/p/bFuoWP34otrHbMdUft.mp4",
        "https://videos2.sex.com/427106/preview_240p.mp4?token=abc",
        "https://thumb-ah.flixcdn.com/xc/vP/vPpcPx/heat-preview/fh_heatmap_prev.m3u8",
    ]
    assert [path_is_media(u) for u in media] == [True] * len(media), media
    # And the two verdicts stay two doors, not one string with two meanings.
    assert _markup_verdict(True)["error"] == "not-a-file"
    assert _markup_verdict(False) == {
        "error": "auth-wall",
        "code": ("not-a-file: markup body under a media URL "
                 "(session-gated host? retry from the page tab)")}
