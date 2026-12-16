"""RT-RANGE0 — ask for the size on the request that is happening anyway.

497 of 598 rows had no denominator (measured on the live db 2026-12-16:
bytesTotal set on 101), because a chunked origin sends no Content-Length on a
plain GET. An open-ended Range costs nothing — it is the same GET with one
header — and makes a Range-honoring origin answer 206 with
`Content-Range: bytes 0-N/SIZE`, which `_declared_total` already prefers.

Control first: an origin that ignores the header must behave exactly as before.
"""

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
