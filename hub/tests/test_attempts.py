"""RT-ATTEMPT: one row per finished try, so a retry leaves a trail.

items.retryAttempt is a counter. Since RT-RETRY made Retry re-arm the row in
place instead of cloning it, the counter is the only trace a row has of its own
past: attempt 3 proves two earlier tries happened and says nothing about what
they were, where they ran, how long each took or what each said. That is the
question the operator keeps asking at the console ("why did that one take four
goes?"), and it is unanswerable from the table as it was.

Pinned here: the V15 migration creates the table; the shape and ordering of
reads; the (itemId, attempt, lane) key behaving like "this lane's answer for this
try" — a re-run replaces its own stale answer, a second lane on the same try
adds its own fact; bytesDone falling back to the item so the caller does not
have to carry it; and the worker writing exactly one row per try for success,
lane error and crash.
"""

import time

from hub import cli


def _enqueue(tmp_hub, item_id, **fields):
    # One jobId per item: /enqueue is idempotent per jobId and drops a re-used
    # jobId's payload as duplicate:true.
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    assert response.json().get("duplicate") is False, f"{item_id} dropped as a duplicate job"
    return item_id


def _park_the_pool(tmp_hub):
    """The pool must not race a test that drives process_item by hand."""
    tmp_hub.app.state.worker_stop.set()


def _stub_lanes(tmp_hub, fetch):
    lanes = tmp_hub.app.state.lanes
    originals = {name: lane.fetch_item for name, lane in lanes.items()}
    for lane in lanes.values():
        lane.fetch_item = fetch
    return originals


def test_the_attempts_table_exists_after_migration(tmp_hub):
    """Control first: a fresh database is at v15 and the table is empty, not absent."""
    version = tmp_hub.db.conn.execute(
        "SELECT MAX(version) FROM schema_version").fetchone()[0]
    assert version >= 15, version
    assert tmp_hub.db.attempt_count() == 0


def test_a_recorded_try_comes_back_oldest_first(tmp_hub):
    tmp_hub.db.record_attempt("item-x", attempt=0, lane="Lane2Direct", outcome="failed",
                             errorClass="hub-offline", errorCode="connect", ms=812,
                             bytesDone=0, finishedAt=1000.0)
    tmp_hub.db.record_attempt("item-x", attempt=1, lane="Lane3Advanced", outcome="complete",
                             ms=4250, bytesDone=512, finishedAt=2000.0)
    rows = tmp_hub.db.list_attempts("item-x")
    assert [row["outcome"] for row in rows] == ["failed", "complete"]
    assert rows[0]["ms"] == 812
    assert rows[0]["errorClass"] == "hub-offline"
    assert rows[1]["lane"] == "Lane3Advanced"
    assert rows[1]["ms"] == 4250
    assert tmp_hub.db.attempt_count() == 2


def test_rerunning_the_same_attempt_on_the_same_lane_replaces_its_own_answer(tmp_hub):
    """INSERT OR REPLACE, not an append: the last word from that lane stands."""
    for ms in (500, 900):
        tmp_hub.db.record_attempt("item-y", attempt=0, lane="Lane2Direct",
                                  outcome="failed", ms=ms, finishedAt=time.time())
    rows = tmp_hub.db.list_attempts("item-y")
    assert len(rows) == 1, rows
    assert rows[0]["ms"] == 900


def test_the_same_try_on_two_lanes_leaves_two_facts(tmp_hub):
    """One try can be worked by two lanes (degraded fallback, manifest escalation)."""
    tmp_hub.db.record_attempt("item-z", attempt=0, lane="Lane3Advanced",
                              outcome="failed", ms=10, finishedAt=1000.0)
    tmp_hub.db.record_attempt("item-z", attempt=0, lane="Lane2Direct",
                              outcome="complete", ms=20, finishedAt=1001.0)
    assert [row["lane"] for row in tmp_hub.db.list_attempts("item-z")] == [
        "Lane3Advanced", "Lane2Direct"]


def test_bytes_done_falls_back_to_the_item_row(tmp_hub):
    """The caller should not have to carry a number the table already has."""
    item_id = _enqueue(tmp_hub, "item-bytes", bytesTotal=1024)
    tmp_hub.db.update_item(item_id, bytesDone=1024)
    record = tmp_hub.db.record_attempt(item_id, outcome="complete", ms=5)
    assert record["bytesDone"] == 1024


def test_bytes_done_is_none_for_an_item_that_is_not_in_the_table(tmp_hub):
    """A ghost itemId must not raise inside the worker's finally block."""
    record = tmp_hub.db.record_attempt("item-ghost", outcome="exception", ms=1)
    assert record["bytesDone"] is None


def _stage_part(tmp_hub, item_id):
    """Put the .part on disk where the hub says it belongs.

    The success path ends in disk.rename_part, which RAISES when the .part is
    missing — a stub lane that fetched nothing is not a completed download, and
    without this the worker's except branch turns a complete item into a failed
    one (measured: "Worker: completed item-try" followed by "filesystem error").
    """
    item = tmp_hub.db.get_item(item_id)
    subdir = tmp_hub.app.state.jobs.item_subdir(item)
    part = tmp_hub.disk.part_path(item["finalName"], subdir)
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"0123456789")
    return part


def test_the_worker_records_exactly_one_row_per_try(tmp_hub, pair_token):
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-try")
    _stage_part(tmp_hub, item_id)
    assert tmp_hub.db.attempt_count() == 0        # control: nothing recorded yet
    originals = _stub_lanes(tmp_hub, lambda item, on_progress=None: {"error": None})
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-try.mp4"})
    finally:
        _restore(tmp_hub, originals)
    rows = tmp_hub.db.list_attempts(item_id)
    assert len(rows) == 1, rows
    row = rows[0]
    assert row["outcome"] == "complete", rows
    assert row["lane"], "the lane that ran must be recorded by name"
    assert row["ms"] >= 0
    assert row["attempt"] == 0
    assert tmp_hub.db.get_item(item_id)["status"] == "complete"


def test_a_lane_error_is_a_recorded_try_with_its_reason(tmp_hub, pair_token):
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-nope")
    originals = _stub_lanes(
        tmp_hub, lambda item, on_progress=None: {"error": "hub-offline", "code": "no-route"})
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-nope.mp4"})
    finally:
        _restore(tmp_hub, originals)
    row = tmp_hub.db.list_attempts(item_id)[0]
    assert row["outcome"] == "failed"
    assert row["errorClass"] == "hub-offline"
    assert row["errorCode"] == "no-route"
    assert tmp_hub.db.get_item(item_id)["status"] == "failed"


def test_a_crash_inside_the_lane_is_still_a_recorded_try(tmp_hub, pair_token):
    """The finally block is the point: an exception still has to leave a fact."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-boom")

    def boom(item, on_progress=None):
        raise RuntimeError("lane exploded")

    originals = _stub_lanes(tmp_hub, boom)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-boom.mp4"})
    finally:
        _restore(tmp_hub, originals)
    rows = tmp_hub.db.list_attempts(item_id)
    assert len(rows) == 1, rows
    row = rows[0]
    assert row["outcome"] == "exception"
    assert row["errorClass"] == "hub-internal"
    assert "lane exploded" in (row["errorCode"] or "")
    # The lane crashed rather than answered, so no lane is credited with the try.
    assert row["lane"] == "", row


def test_a_retry_records_a_second_row_against_the_same_item(tmp_hub, pair_token):
    """This is the whole reason for the table: attempt 1 exists next to attempt 0."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-twice")
    originals = _stub_lanes(
        tmp_hub, lambda item, on_progress=None: {"error": "hub-offline", "code": "no-route"})
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-twice.mp4"})
        tmp_hub.client.post("/command", json={"type": "retry", "itemId": item_id})
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-twice.mp4"})
    finally:
        _restore(tmp_hub, originals)
    rows = tmp_hub.db.list_attempts(item_id)
    assert [row["attempt"] for row in rows] == [0, 1], rows
    assert tmp_hub.db.get_item(item_id)["retryAttempt"] == 1


# --------------------------------------------------------------------------- #
# RT-LANEFACT: the row must name the lane that ran, not the one that was asked.
# --------------------------------------------------------------------------- #

def test_the_row_lands_on_the_lane_that_actually_ran(tmp_hub, pair_token):
    """Manifest escalation moves the work; the row used to stay behind.

    The lane is re-dispatched to the segment lane when the bytes turn out to be a
    playlist body, and the degraded fallback moves it the other way. Neither told
    the row, and update_item silently dropped the attempt because `lane` was not
    in its allowlist. Measured on the live db: 60 Lane3Widepipe successes for
    cdn.gff.network in lane_outcomes, 556 rows on that host all reading
    lane='server-safe'.
    """
    from hub.lanes.lane2_direct import ESCALATE_MANIFEST
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-escalate")
    _stage_part(tmp_hub, item_id)
    dispatched = tmp_hub.db.get_item(item_id)["lane"]
    seen = {"count": 0}

    def manifest_stub(item, on_progress=None):
        seen["count"] += 1
        if seen["count"] == 1:
            # first lane: the body says playlist, so the worker re-dispatches
            return {"error": "not-a-file", "code": "markup-body",
                    "escalate": ESCALATE_MANIFEST}
        return {"error": "not-a-file", "code": "markup-body"}

    originals = _stub_lanes(tmp_hub, manifest_stub)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-escalate.mp4"})
    finally:
        _restore(tmp_hub, originals)
    row = tmp_hub.db.get_item(item_id)
    assert seen["count"] == 2, "the escalation must have run a second lane"
    assert row["lane"] == "widepipe", (row["lane"], dispatched)
    assert row["lane"] != dispatched, "the point: the runner differs from the ask"
    attempt = tmp_hub.db.list_attempts(item_id)[0]
    assert attempt["lane"] == "widepipe", attempt


def test_an_unknown_lane_name_keeps_its_own_name():
    """A lane added to hub/lanes must not crash the worker for want of a table."""
    from hub.protocol import lane_label
    assert lane_label("Lane2Direct") == "server-safe"
    assert lane_label("Lane3Widepipe") == "widepipe"
    assert lane_label("Lane9Future") == "Lane9Future"
    assert lane_label(None) == ""


def test_the_route_needs_the_token(tmp_hub):
    response = tmp_hub.client.get("/attempts?itemId=item-1",
                                  headers={"authorization": "Bearer not-the-token"})
    assert response.status_code in (401, 403)


def test_the_route_refuses_to_guess_an_item(tmp_hub, pair_token):
    response = tmp_hub.client.get("/attempts")
    assert response.status_code == 400
    body = response.json()
    assert body["error"] == "bad-request"
    assert body["code"] == "itemId required"


def test_the_route_answers_with_the_trail(tmp_hub, pair_token):
    tmp_hub.db.record_attempt("item-route", attempt=0, lane="Lane2Direct",
                              outcome="complete", ms=12)
    body = tmp_hub.client.get("/attempts?itemId=item-route").json()
    assert body["itemId"] == "item-route"
    assert [row["outcome"] for row in body["attempts"]] == ["complete"]


def test_hub_attempts_prints_the_trail(tmp_hub, pair_token):
    item_id = _enqueue(tmp_hub, "item-verb")
    tmp_hub.db.record_attempt(item_id, attempt=0, lane="Lane2Direct", outcome="failed",
                             errorClass="hub-offline", errorCode="no-route", ms=812,
                             proxy="socks5h://127.0.0.1:9150", finishedAt=time.time())
    out = []
    code = cli.run(["attempts", item_id],
                   base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    text = "\n".join(out)
    # RT-TRYWORD changed this expectation deliberately: the card used to print the
    # raw 0-based column ("try 0") while `hub replay` printed retryAttempt + 1
    # ("try 1") for the same row. Human surfaces are 1-based now; /attempts still
    # answers the column, which is what the two API tests above assert. The clock
    # and the UTC label are pinned in tests/test_cli_attempts.py.
    assert "try 1" in text and "Lane2Direct" in text and "812 ms" in text
    assert "hub-offline/no-route" in text
    assert "via socks5h://127.0.0.1:9150" in text
    assert f"(1 recorded attempt(s) for {item_id}, times UTC)" in text


def test_hub_attempts_says_so_when_nothing_was_recorded(tmp_hub, pair_token):
    """RT-FINDID split one sentence into the two facts it was covering.

    Before it, `attempts <id>` printed "no try recorded yet" (exit 0) for BOTH a
    row that exists and has genuinely never been tried and an id that is nowhere
    in the hub — so a fragment pasted without its `item-` prefix read as an
    all-clear from the one card whose job is to say whether anything was tried.
    """
    tmp_hub.client.post("/enqueue", json={
        "jobId": "job-never-tried",
        "items": [{"itemId": "item-never-tried",
                   "url": "https://cdn.test/never-tried.mp4"}]})
    out = []
    code = cli.run(["attempts", "item-never-tried"],
                   base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert "no try recorded yet" in " ".join(out), out

    away = []
    code = cli.run(["attempts", "item-never-existed"],
                   base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=away.append)
    assert code == cli.EXIT_BAD_ARGS, away
    text = " ".join(away)
    assert "item-never-existed is not in this hub" in text, away
    assert "rows searched" in text, away


def test_hub_attempts_without_an_id_is_a_usage_line_not_an_error(tmp_hub, pair_token):
    out = []
    code = cli.run(["attempts"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS
    assert "usage: hub attempts <itemId>" in " ".join(out)


def _restore(tmp_hub, originals):
    for name, fetch in originals.items():
        tmp_hub.app.state.lanes[name].fetch_item = fetch
