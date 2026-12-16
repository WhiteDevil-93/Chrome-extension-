"""RT-RANGE0 — ask for the size on the request that is happening anyway.

497 of 598 rows had no denominator (measured on the live db 2026-12-16:
bytesTotal set on 101), because a chunked origin sends no Content-Length on a
plain GET. An open-ended Range costs nothing — it is the same GET with one
header — and makes a Range-honoring origin answer 206 with
`Content-Range: bytes 0-N/SIZE`, which `_declared_total` already prefers.

Control first: an origin that ignores the header must behave exactly as before.
"""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from hub.lanes import lane2_direct


BODY = b"z" * 1024
CHUNKED = {"Content-Type": "video/mp4"}          # a chunked 200: no Content-Length


class FakeResp:
    def __init__(self, status, headers, body=BODY):
        self.status_code = status
        self.headers = headers
        self._body = body

    def iter_content(self, chunk_size=1):
        yield self._body

    def close(self):
        pass


class Recorder:
    """Stands in for _confined_get and keeps the Range each call actually sent."""

    def __init__(self, responder):
        self.calls = []
        self.responder = responder

    def __call__(self, url, headers, proxies, timeout):
        self.calls.append(dict(headers))
        return self.responder(headers)


def _fetch(tmp_hub, monkeypatch, responder, **item_extra):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    rec = Recorder(responder)
    monkeypatch.setattr(lane2_direct, "_confined_get", rec)
    _enqueue(tmp_hub, **item_extra)
    lane = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk,
                                                tmp_hub.telemetry),
                       tmp_hub.telemetry)
    result = lane.fetch_item(tmp_hub.db.get_item("item-lane2"))
    return result, rec, tmp_hub.db.get_item("item-lane2")


def test_control_a_range_ignoring_chunked_origin_is_unchanged(tmp_hub, pair_token, monkeypatch):
    """CONTROL. Origin ignores Range and declares nothing: the file lands, the
    total stays unknown, and the row must not be blamed for the new header."""
    result, rec, item = _fetch(
        tmp_hub, monkeypatch,
        lambda h: FakeResp(200, dict(CHUNKED)))

    assert "error" not in result, result
    assert result["bytesDone"] == len(BODY)
    assert not item["bytesTotal"]
    assert rec.calls[0]["Range"] == "bytes=0-"        # what we sent
    assert len(rec.calls) == 1                        # and only once


def test_a_range_honoring_origin_now_declares_the_size(tmp_hub, pair_token, monkeypatch):
    """The fix: 206 + Content-Range on our open Range gives the row a real
    denominator with no extra request."""
    def respond(headers):
        if headers.get("Range") == "bytes=0-":
            return FakeResp(206, {"Content-Type": "video/mp4",
                                  "Content-Range": f"bytes 0-{len(BODY) - 1}/{len(BODY)}"})
        return FakeResp(200, dict(CHUNKED))

    result, rec, item = _fetch(tmp_hub, monkeypatch, respond)

    assert "error" not in result, result
    assert result["bytesDone"] == len(BODY)
    assert item["bytesTotal"] == len(BODY)
    assert rec.calls[0]["Range"] == "bytes=0-"


def test_a_416_on_our_own_open_range_is_not_the_urls_fault(tmp_hub, pair_token, monkeypatch):
    """The guard. An origin that refuses `bytes=0-` with 416 used to have the
    row filed bad-request; the header is ours, so the lane asks plainly once and
    the plain 200 still delivers the file and its Content-Length."""
    def respond(headers):
        if headers.get("Range"):
            return FakeResp(416, {"Content-Type": "video/mp4"}, body=b"")
        return FakeResp(200, {"Content-Type": "video/mp4",
                              "Content-Length": str(len(BODY))})

    result, rec, item = _fetch(tmp_hub, monkeypatch, respond)

    assert "error" not in result, result
    assert result["bytesDone"] == len(BODY)
    assert item["bytesTotal"] == len(BODY)
    assert len(rec.calls) == 2
    assert "Range" in rec.calls[0] and "Range" not in rec.calls[1]


def test_the_open_range_is_not_sent_on_a_resume(tmp_hub, pair_token, monkeypatch):
    """A resumed pull already names its own offset; the lane must not overwrite
    `bytes=14524-` with `bytes=0-` and re-fetch a whole file from the start."""
    result, rec, item = _fetch(tmp_hub, monkeypatch,
                               lambda h: FakeResp(200, dict(CHUNKED)),
                               resume_offset=14524)

    assert rec.calls[0]["Range"] == "bytes=14524-"


def _enqueue(tmp_hub, resume_offset=None, **extra):
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": "item-lane2", "url": "https://cdn.example.invalid/x.mp4",
            "namingHint": "test-video", "laneTag": "server-safe", "priority": 50}
    item.update(extra)
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-lane2", "items": [item],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200, r.text
    if resume_offset:
        # The lane reads its resume point off the ack record, exactly as a
        # restarted hub would leave it.
        tmp_hub.db.update_item("item-lane2",
                               ackedChunks=lane2_direct._acked_from_bytes(resume_offset),
                               bytesDone=resume_offset)



# ---------------------------------------------------------------------------
# RT-RANGE0PROOF — the same three claims on a real wire, with _confined_get
# unpatched. test_lane2.py already points the lane at a local Range-honoring
# origin, but that origin answers a plain GET with a Content-Length as well, so
# `bytesTotal == len(body)` there holds with or without this header: it cannot
# fail, so it proves nothing about RT-RANGE0. The shape that actually motivated
# the change (measured: 497 of 598 rows had no denominator) is an origin that
# streams chunked and says NOTHING about size on a plain GET — the denominator
# exists only if the lane asks for it.
# ---------------------------------------------------------------------------


class ChunkedRangeOrigin(BaseHTTPRequestHandler):
    """Chunked 200 with no Content-Length; 206 + Content-Range to a Range.

    `star_total` reproduces the other honest 206 shape — a server that knows the
    range but not the size — which must NOT manufacture a denominator.
    """

    body = b""
    star_total = False
    seen = None

    def do_GET(self):
        rng = self.headers.get("Range")
        type(self).seen.append(rng)
        if rng and rng.startswith("bytes="):
            start = int(rng.split("=", 1)[1].split("-", 1)[0])
            total = "*" if self.star_total else str(len(self.body))
            end = "*" if self.star_total else str(len(self.body) - 1)
            self.send_response(206)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
            self.send_header("Content-Length", str(len(self.body) - start))
            self.end_headers()
            self.wfile.write(self.body[start:])
            return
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


class RangeRefusingOrigin(ChunkedRangeOrigin):
    """Any Range at all is 416 for this origin — the header is ours, so the
    refused request is our fault and the plain retry is our job."""

    def do_GET(self):
        rng = self.headers.get("Range")
        type(self).seen.append(rng)
        if rng:
            self.send_response(416)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Range", f"bytes */{len(self.body)}")
            self.end_headers()
            self.wfile.write(b"")
            return
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)


@pytest.fixture
def local_origin():
    """Serve a handler class on an ephemeral port; hand back (url, class)."""
    servers = []

    def start(handler_cls, body, **flags):
        class Origin(handler_cls):
            pass

        Origin.body = body
        Origin.seen = []
        Origin.star_total = flags.get("star_total", handler_cls.star_total)
        server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        servers.append(server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_address[1]
        return f"http://127.0.0.1:{port}/x.mp4", Origin

    yield start

    for server in servers:
        server.shutdown()


def _enqueue_url(tmp_hub, url):
    tmp_hub.app.state.worker_stop.set()
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-lane2",
        "items": [{"itemId": "item-lane2", "url": url, "namingHint": "test-video",
                   "laneTag": "server-safe", "priority": 50}],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200, r.text


def _pull(tmp_hub):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    lane = Lane2Direct(tmp_hub.disk,
                       JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry),
                       tmp_hub.telemetry)
    return lane.fetch_item(tmp_hub.db.get_item("item-lane2"))


def test_control_that_same_origin_without_our_header_declares_nothing(
        tmp_hub, pair_token, local_origin, monkeypatch):
    """CONTROL, and the falsifier for the arm below. Same origin, same body,
    same lane — only the header we add is withheld. On a real chunked wire the
    file still lands complete and bytesTotal stays NULL, which is exactly the
    497-of-598 state the fix targets."""
    body = b"z" * 5000
    url, Origin = local_origin(ChunkedRangeOrigin, body)
    _enqueue_url(tmp_hub, url)

    real_get = lane2_direct._confined_get

    def without_open_range(url_, headers, proxies, timeout):
        headers.pop("Range", None)
        return real_get(url_, headers, proxies, timeout)

    monkeypatch.setattr(lane2_direct, "_confined_get", without_open_range)
    result = _pull(tmp_hub)

    assert "error" not in result, result
    assert result["bytesDone"] == len(body)
    assert not tmp_hub.db.get_item("item-lane2")["bytesTotal"]
    assert Origin.seen == [None]           # the origin really was asked plainly


def test_on_a_real_wire_the_open_range_buys_the_denominator(
        tmp_hub, pair_token, local_origin):
    """The fix, unpatched: the lane's own `bytes=0-` turns the plain GET into a
    206 whose Content-Range names the size, at the cost of one header on the
    request that was happening anyway — one request, full body, real size."""
    body = b"z" * 5000
    url, Origin = local_origin(ChunkedRangeOrigin, body)
    _enqueue_url(tmp_hub, url)

    result = _pull(tmp_hub)

    assert "error" not in result, result
    assert Origin.seen == ["bytes=0-"]     # asked once, and asked with the range
    assert result["bytesDone"] == len(body)
    item = tmp_hub.db.get_item("item-lane2")
    assert item["bytesTotal"] == len(body)
    part = tmp_hub.disk.part_path(item["finalName"], "Downloads")
    landed = sorted((tmp_hub.disk.root / "Downloads").glob("*"))
    assert len(landed) == 1, landed            # no .part2 leftover from a fake reject
    assert landed[0].name == part.name
    assert part.stat().st_size == len(body)    # a 206 to bytes=0- is not a truncation


def test_a_star_total_on_the_wire_still_declares_nothing(
        tmp_hub, pair_token, local_origin):
    """The guard on the wire: `Content-Range: bytes 0-*/N` names no total, so a
    206 alone must never be read as a size."""
    body = b"z" * 5000
    url, Origin = local_origin(ChunkedRangeOrigin, body, star_total=True)
    _enqueue_url(tmp_hub, url)

    result = _pull(tmp_hub)

    assert "error" not in result, result
    assert Origin.seen == ["bytes=0-"]
    assert result["bytesDone"] == len(body)
    assert not tmp_hub.db.get_item("item-lane2")["bytesTotal"]


def test_a_416_on_the_real_wire_is_answered_with_one_plain_retry(
        tmp_hub, pair_token, local_origin):
    """The own-fault path against a live origin: the lane asked, the origin
    refused, so the lane asks plainly once and the 200 delivers the file and its
    own Content-Length. Two requests, both ours, and the row still has a size."""
    body = b"z" * 5000
    url, Origin = local_origin(RangeRefusingOrigin, body)
    _enqueue_url(tmp_hub, url)

    result = _pull(tmp_hub)

    assert "error" not in result, result
    assert Origin.seen == ["bytes=0-", None]
    assert result["bytesDone"] == len(body)
    assert tmp_hub.db.get_item("item-lane2")["bytesTotal"] == len(body)
