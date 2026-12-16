"""RT-EXPIRED — a dead signed link is its own fact, end to end.

Measured 2026-12-14 in the live db: 158 rows died on http-410 and every one was
filed `failed / hub-offline` ("the hub could not reach the origin") when the
origin had answered perfectly well. `ItemState.EXPIRED` and
`ErrorClass.EXPIRED_URL` both existed in protocol.py with no producer, and
background.js already handled an `expired` event nobody could send. These tests
pin the whole chain: the lane says `expired-url`, the worker files `expired`,
the ledger stamps the lane without demoting it, and a completed row stops
wearing the scar of the attempt that failed.
"""

import time
from http.server import BaseHTTPRequestHandler

from hub import lane_memory
from hub.jobs import JobManager
from hub.lanes import Lane2Direct
from test_lane2 import origin_server  # noqa: F401  (fixture)


class GoneOrigin(BaseHTTPRequestHandler):
    """410 Gone — the signed URL outlived its own signature."""

    body = b"Gone"

    def do_GET(self):
        self.send_response(410)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def _enqueue(tmp_hub, url, item_id="item-410", stop_worker=True):
    if stop_worker:
        # The pool thread would race a direct lane call on the same row.
        tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{
            "itemId": item_id,
            "url": url,
            "namingHint": "signed-clip",
            "laneTag": "server-safe",
            "priority": 50,
        }],
        "source": "extension",
    })
    assert response.status_code == 200
    return tmp_hub.db.get_item(item_id)


def _lane(tmp_hub):
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    return jobs, Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)


def test_a_410_says_expired_url_rather_than_hub_offline(tmp_hub, pair_token, origin_server):  # noqa: F811
    url = origin_server(GoneOrigin, b"Gone")
    item = _enqueue(tmp_hub, url)
    _, lane = _lane(tmp_hub)

    result = lane.fetch_item(item)

    assert result["error"] == "expired-url", result
    assert result["code"] == "http-410", result
    assert "error" in result and result["error"] != "hub-offline"


def test_expire_item_lands_the_row_where_retry_accepts_it(tmp_hub, pair_token):
    item = _enqueue(tmp_hub, "https://cdn.test/key=abc,media=hls4", "item-expire")
    jobs, _ = _lane(tmp_hub)
    tmp_hub.db.update_item("item-expire", bytesDone=4096,
                           ackedChunks=[{"index": 0, "byteLength": 4096}])

    event = jobs.expire_item("item-expire", "expired-url", "http-410")

    row = tmp_hub.db.get_item("item-expire")
    assert event["state"] == "expired", event
    assert row["status"] == "expired"
    assert row["errorClass"] == "expired-url"
    assert row["errorCode"] == "http-410"
    # The ack record must not outlive the .part it describes (the http-416 trap).
    assert row["bytesDone"] == 0
    assert row["ackedChunks"] == []
    # expired is re-armable exactly like failed.
    jobs.retry_item("item-expire")
    assert tmp_hub.db.get_item("item-expire")["status"] == "queued"
    assert tmp_hub.db.get_item("item-expire")["errorClass"] is None


def test_a_dead_link_stamps_the_lane_without_demoting_it(tmp_hub, pair_token):
    """Three fails demote a lane; three dead links must not."""
    host = "cdn.test"
    verdict = lane_memory.classify_lane_error("http-410")
    assert verdict == "unavailable"

    for _ in range(3):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", False, verdict,
                                     counts_fail=False)
    record = tmp_hub.db.lane_outcomes(host)["Lane2Direct"]
    assert record["fail"] == 0, record
    assert record["status"] == "unavailable", record
    assert record["ts"] > 0, record

    # A lane-shaped failure on the same host still counts, so the demotion rule
    # is not lost — only the dead-link case is exempt.
    tmp_hub.db.note_lane_outcome(host, "Lane2Direct", False, "blocked")
    assert tmp_hub.db.lane_outcomes(host)["Lane2Direct"]["fail"] == 1


def test_a_completed_row_does_not_keep_the_scar_of_a_failed_attempt(tmp_hub, pair_token):
    """35 complete rows carried an errorClass in the live census; none may."""
    item = _enqueue(tmp_hub, "https://cdn.test/clip.mp4", "item-scar")
    jobs, _ = _lane(tmp_hub)
    tmp_hub.db.update_item("item-scar", errorClass="hub-offline",
                           errorCode="http-416", bytesTotal=2048, bytesDone=2048)
    # A file must exist for the rename to land.
    part = tmp_hub.disk.part_path(item["finalName"], subdir=None)
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"z" * 2048)

    jobs.complete_item("item-scar")

    row = tmp_hub.db.get_item("item-scar")
    assert row["status"] == "complete"
    assert row["errorClass"] is None, row
    assert row["errorCode"] is None, row
    assert row["checksum"], "completion must still prove the bytes"


def test_the_worker_files_a_dead_link_as_expired_not_failed(tmp_hub, pair_token, origin_server):  # noqa: F811
    """Through the pool, not a lane call: this is the row the Expired card
    counts, and the row the ledger must not punish the lane for."""
    url = origin_server(GoneOrigin, b"Gone")
    _enqueue(tmp_hub, url, "item-pool", stop_worker=False)

    deadline = time.time() + 60
    row = tmp_hub.db.get_item("item-pool")
    while time.time() < deadline and row["status"] not in ("expired", "failed", "complete"):
        time.sleep(0.2)
        row = tmp_hub.db.get_item("item-pool")

    assert row["status"] == "expired", row
    assert row["errorClass"] == "expired-url", row
    assert row["errorCode"] == "http-410", row
    outcomes = tmp_hub.db.conn.execute(
        "SELECT host, lane, ok, fail, status FROM lane_outcomes").fetchall()
    assert outcomes == [], "the loopback fixture is not a remote site's lane record"
    tmp_hub.db.note_lane_outcome("cdn.test", "Lane2Direct", False,
                                 status="unavailable", counts_fail=False)
    outcomes = tmp_hub.db.conn.execute(
        "SELECT host, lane, ok, fail, status FROM lane_outcomes").fetchall()
    assert all(fail == 0 for (_host, _lane, _ok, fail, _status) in outcomes), outcomes
    assert any(status == "unavailable" for (_h, _l, _o, _f, status) in outcomes), outcomes


def test_the_lane_ledger_row_still_ages(tmp_hub, pair_token):
    """A non-counting stamp refreshes ts, so lane memory does not go stale."""
    tmp_hub.db.note_lane_outcome("age.test", "Lane2Direct", True)
    before = tmp_hub.db.lane_outcomes("age.test")["Lane2Direct"]["ts"]
    time.sleep(0.01)
    tmp_hub.db.note_lane_outcome("age.test", "Lane2Direct", False, "unavailable",
                                 counts_fail=False)
    after = tmp_hub.db.lane_outcomes("age.test")["Lane2Direct"]["ts"]
    assert after > before
