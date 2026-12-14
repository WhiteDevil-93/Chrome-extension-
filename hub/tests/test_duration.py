"""RT-DURATION: a finished row says how long the run took.

`attempts.ms` has recorded per-try durations since RT-ATTEMPT, and `items` has
never had a run clock: `created_at`/`updated_at` are one-second strings, and 12
rows of an enqueue burst share one second on the live hub, so a row could not
say whether its pull ran for a third of a second or a full one. Measured
2026-12-14 on the live db: 1,235 rows, none of them able to answer "how long did
that take" - which is the first question after "did it work", and the only
answer to "is this host slow or is Tor slow".

`durationMs` is the RUN clock, stamped from the same monotonic reading that
writes the attempt row, so the two can never disagree. `startedAt` is when the
worker dispatched it, re-stamped on every attempt: the row describes the try
that produced it, and the earlier tries already have their own rows.
"""

import time


def _enqueue(tmp_hub, item_id, **fields):
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    assert response.json().get("duplicate") is False, f"{item_id} dropped as a duplicate job"
    return item_id


def _park_the_pool(tmp_hub):
    tmp_hub.app.state.worker_stop.set()


def _stub_lanes(tmp_hub, fetch):
    lanes = tmp_hub.app.state.lanes
    originals = {name: lane.fetch_item for name, lane in lanes.items()}
    for lane in lanes.values():
        lane.fetch_item = fetch
    return originals


def _restore(tmp_hub, originals):
    for name, fetch in originals.items():
        tmp_hub.app.state.lanes[name].fetch_item = fetch


def _stage_part(tmp_hub, item_id):
    item = tmp_hub.db.get_item(item_id)
    subdir = tmp_hub.app.state.jobs.item_subdir(item)
    part = tmp_hub.disk.part_path(item["finalName"], subdir)
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"0123456789")
    return part


def _slow_success(item, on_progress=None):
    """A lane that visibly takes time, so a zero from a rounding bug is a fail
    rather than an accident that happened to pass."""
    time.sleep(0.02)
    return {"error": None}


def test_control_v19_lands_both_columns_on_a_fresh_db(tmp_hub):
    version = tmp_hub.db.conn.execute(
        "SELECT MAX(version) FROM schema_version").fetchone()[0]
    assert version >= 19, version
    columns = {r[1] for r in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert {"startedAt", "durationMs"} <= columns, sorted(columns)
    # Control for the NULL meaning: an item that has not run has neither.
    item_id = _enqueue(tmp_hub, "item-dur-control")
    row = tmp_hub.db.get_item(item_id)
    assert row["startedAt"] is None and row["durationMs"] is None


def test_a_completed_run_records_when_it_started_and_how_long_it_ran(tmp_hub, pair_token):
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-dur-run")
    _stage_part(tmp_hub, item_id)
    originals = _stub_lanes(tmp_hub, _slow_success)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-dur-run.mp4"})
    finally:
        _restore(tmp_hub, originals)
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "complete", row["status"]
    assert row["startedAt"] and str(row["startedAt"]).endswith("Z"), row["startedAt"]
    assert isinstance(row["durationMs"], int) and row["durationMs"] >= 10, row["durationMs"]


def test_the_row_and_its_attempt_trail_share_one_clock(tmp_hub, pair_token):
    """The falsifier for writing the two facts from two readings: if they can
    drift, `hub tail` and the console row disagree about the same try."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-dur-clock")
    _stage_part(tmp_hub, item_id)
    originals = _stub_lanes(tmp_hub, _slow_success)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-dur-clock.mp4"})
    finally:
        _restore(tmp_hub, originals)
    attempts = tmp_hub.db.list_attempts(item_id)
    assert len(attempts) == 1, attempts
    assert tmp_hub.db.get_item(item_id)["durationMs"] == attempts[0]["ms"]


def test_a_failed_run_is_timed_too(tmp_hub, pair_token):
    """Duration is not a success reward - a pull that died at 90 seconds took 90
    seconds, and that is the number the operator needs."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-dur-fail")

    def failing(item, on_progress=None):
        time.sleep(0.02)
        return {"error": "hub-offline", "code": "ProxyError"}

    originals = _stub_lanes(tmp_hub, failing)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-dur-fail.mp4"})
    finally:
        _restore(tmp_hub, originals)
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "failed", row["status"]
    assert row["durationMs"] >= 10, row["durationMs"]
    assert row["startedAt"]


def test_a_retry_restamps_the_run_clock_instead_of_adding_to_it(tmp_hub, pair_token):
    """durationMs is the try that produced the row, not the sum of the tries:
    the trail already holds the earlier ones and double-counting would make the
    row and its trail answer different questions."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-dur-retry")
    _stage_part(tmp_hub, item_id)

    def failing(item, on_progress=None):
        time.sleep(0.02)
        return {"error": "hub-offline", "code": "ProxyError"}

    # A complete row refuses a retry (`not-retryable: complete`), so the first
    # try has to fail for the second one to be legal.
    originals = _stub_lanes(tmp_hub, failing)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-dur-retry.mp4"})
        first = tmp_hub.db.get_item(item_id)
        assert first["status"] == "failed", first["status"]
        started_first = first["startedAt"]
        ms_first = first["durationMs"]
        assert ms_first >= 10, first
        command = tmp_hub.client.post("/command", json={"type": "retry", "itemId": item_id})
        assert command.status_code == 200, command.text
        # fail_item took the .part with it (keep_failed_parts is off), so the
        # second try has to be given one again or it dies in rename, not here.
        _stage_part(tmp_hub, item_id)
        _restore(tmp_hub, originals)
        originals = _stub_lanes(tmp_hub, _slow_success)
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": "https://cdn.test/item-dur-retry.mp4"})
    finally:
        _restore(tmp_hub, originals)
    second = tmp_hub.db.get_item(item_id)
    assert second["status"] == "complete", second["status"]
    assert second["startedAt"] >= started_first, (started_first, second["startedAt"])
    assert second["durationMs"] >= 10, second["durationMs"]
    # And it is the second try's own number, not first + second.
    attempts = tmp_hub.db.list_attempts(item_id)
    assert len(attempts) == 2, attempts
    assert second["durationMs"] == attempts[-1]["ms"], (second["durationMs"], attempts)


def test_both_endpoints_answer_the_new_columns(tmp_hub, pair_token):
    """/api/jobs is a whitelist that has already fallen behind the UI three times
    (RT-API), and /item drives `hub replay`. A column the routes do not answer
    is a column the operator never sees."""
    item_id = _enqueue(tmp_hub, "item-dur-wire")
    tmp_hub.db.update_item(item_id, startedAt="2026-12-14T10:00:00Z", durationMs=4200)
    row = next(r for r in tmp_hub.client.get("/api/jobs").json() if r["itemId"] == item_id)
    assert row["durationMs"] == 4200, row
    item = tmp_hub.client.get(f"/item?itemId={item_id}").json()
    assert item["durationMs"] == 4200, item
    assert item["startedAt"] == "2026-12-14T10:00:00Z", item


def test_an_untimed_row_answers_null_not_zero(tmp_hub, pair_token):
    """"no duration recorded" is not "it took no time", and the console prints
    nothing for null rather than a false `took 0 ms`."""
    item_id = _enqueue(tmp_hub, "item-dur-null")
    row = next(r for r in tmp_hub.client.get("/api/jobs").json() if r["itemId"] == item_id)
    assert "durationMs" in row and row["durationMs"] is None, row
