"""RT-ATTEMPTBYTES: a failed try recorded 0 bytes whatever it had pulled.

Measured on the live hub before the change: **47 of 48** failed rows and **645 of
712** expired rows carry bytesDone 0 — including `item-22a4b07e`, which pulled a
336 MB file through a Tor exit and died with `segment fetch: ConnectionError:
SOCKSHTTPSConnectionPool(...) ... General SOCKS server failure` and a row reading
`bytesDone 0`.

The zero is not a bug where it lives. `jobs._terminate_item` clears the `.part`
with the row, so the next retry must Range from 0, and it zeroes `bytesDone` in
the same statement that clears `ackedChunks` — otherwise a retry asks the server
for bytes past a file that no longer exists (the http-416 cluster measured
2026-12-14). What was wrong is that `HubDB.record_attempt` falls back to reading
`items.bytesDone` when the caller passes none, and the worker never passed one —
so the attempt trail, whose entire job is "what was each try", inherited the
teardown zero and could not tell 336 MB of burned bandwidth from a try that
never got a first byte.

The fix keeps both truths: the item row keeps the resume zero, and the worker —
which is the only thing that ever saw the lane's progress calls — hands
`record_attempt` the last number the lane reported for that try.
"""

def _enqueue(tmp_hub, item_id, **fields):
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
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


def _restore(tmp_hub, originals):
    for name, fetch in originals.items():
        tmp_hub.app.state.lanes[name].fetch_item = fetch


def _stage_part(tmp_hub, item_id, size=64):
    """The success path ends in disk.rename_part, which raises without this."""
    item = tmp_hub.db.get_item(item_id)
    subdir = tmp_hub.app.state.jobs.item_subdir(item)
    part = tmp_hub.disk.part_path(item["finalName"], subdir)
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"x" * size)
    return part


def _process(tmp_hub, item_id, fetch):
    originals = _stub_lanes(tmp_hub, fetch)
    try:
        tmp_hub.app.state.process_item({"itemId": item_id,
                                        "url": f"https://cdn.test/{item_id}.mp4"})
    finally:
        _restore(tmp_hub, originals)


# ----------------------------------------------------------------------- control


def test_control_a_lane_that_reports_progress_moves_the_row(tmp_hub):
    """Positive control for the lane: progress really does reach items.bytesDone,
    so the zero below is the teardown and not a missing callback."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-control")

    def fetch(item, on_progress=None):
        on_progress(item["itemId"], 4096)
        return {"error": "engine-failed", "code": "mid-write"}

    _process(tmp_hub, item_id, fetch)
    assert tmp_hub.db.get_item(item_id)["status"] == "failed"
    # The teardown zero, quoted so the next test's claim means something.
    assert tmp_hub.db.get_item(item_id)["bytesDone"] == 0


def test_a_failed_try_keeps_the_bytes_it_moved(tmp_hub):
    """The finding: 336 MB through a dead exit must not file as 0 bytes."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-big-fail")
    moved = 336 * 1024 * 1024

    def fetch(item, on_progress=None):
        on_progress(item["itemId"], 12 * 1024 * 1024)
        on_progress(item["itemId"], moved)          # last call wins
        return {"error": "engine-failed",
                "code": "segment fetch: ConnectionError: SOCKS server failure"}

    _process(tmp_hub, item_id, fetch)
    row = tmp_hub.db.list_attempts(item_id)[0]
    assert row["outcome"] == "failed", row
    assert row["bytesDone"] == moved, row
    # ...while the item row keeps the resume truth the next retry depends on.
    assert tmp_hub.db.get_item(item_id)["bytesDone"] == 0


def test_falsifier_a_try_that_never_moved_is_not_invented(tmp_hub):
    """No progress call means no number, and the recorded answer stays falsy —
    the fix must not manufacture bytes for a link that 403'd on the manifest."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-never-moved")
    # engine-failed on purpose: signing-expired and expired-url are the worker's
    # DEAD_LINK_ERRORS, which route to `expired` and are excluded from the lane
    # demotion — a different lane of behaviour than the one under test.
    _process(tmp_hub, item_id,
             lambda item, on_progress=None: {"error": "engine-failed",
                                             "code": "manifest declares no segments"})
    row = tmp_hub.db.list_attempts(item_id)[0]
    assert row["outcome"] == "failed", row
    assert not row["bytesDone"], row


def test_a_completed_try_still_reports_its_bytes(tmp_hub):
    """The success path must not move: it used to read the number off the item
    row, and it still answers the same either way."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-done")
    _stage_part(tmp_hub, item_id)

    def fetch(item, on_progress=None):
        on_progress(item["itemId"], 64)
        return {"error": None, "bytesDone": 64}

    _process(tmp_hub, item_id, fetch)
    assert tmp_hub.db.get_item(item_id)["status"] == "complete"
    assert tmp_hub.db.list_attempts(item_id)[0]["bytesDone"] == 64


def test_each_try_keeps_its_own_number(tmp_hub):
    """The cell is per dispatch, not per item: a 300 MB try that died and a
    4 MB retry that died must not report the same figure."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-two-tries")

    def big(item, on_progress=None):
        on_progress(item["itemId"], 300 * 1024 * 1024)
        return {"error": "hub-offline", "code": "circuit died"}

    def small(item, on_progress=None):
        on_progress(item["itemId"], 4 * 1024 * 1024)
        return {"error": "hub-offline", "code": "circuit died again"}

    _process(tmp_hub, item_id, big)
    # What Retry does: re-arm the row AND bump retryAttempt. Without the bump both
    # tries are attempt 0 on one lane, which is the (itemId, attempt, lane) key, so
    # the second write replaces the first - correct for a re-run, wrong for a retry.
    tmp_hub.db.update_item(item_id, status="queued", errorClass=None, errorCode=None,
                           retryAttempt=1)
    _process(tmp_hub, item_id, small)
    rows = tmp_hub.db.list_attempts(item_id)
    assert [row["bytesDone"] for row in rows] == [300 * 1024 * 1024, 4 * 1024 * 1024], rows
    assert [row["outcome"] for row in rows] == ["failed", "failed"], rows
    assert [row["attempt"] for row in rows] == [0, 1], rows


def test_a_progress_call_with_no_number_does_not_erase_the_last_one(tmp_hub):
    """A lane emitting progress(None) — a total it could not determine — must not
    rewrite the bytes it already moved."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-none")

    def fetch(item, on_progress=None):
        on_progress(item["itemId"], 8192)
        on_progress(item["itemId"], None)
        return {"error": "hub-offline", "code": "socket reset"}

    _process(tmp_hub, item_id, fetch)
    assert tmp_hub.db.list_attempts(item_id)[0]["bytesDone"] == 8192


def test_an_exception_inside_the_lane_still_records_the_bytes(tmp_hub):
    """The finally block is the writer, so a raised lane gets the same treatment
    as a returned error — the number exists before the lane unwinds."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-raised")

    def fetch(item, on_progress=None):
        on_progress(item["itemId"], 70_000)
        raise RuntimeError("segment sink died")

    _process(tmp_hub, item_id, fetch)
    row = tmp_hub.db.list_attempts(item_id)[0]
    assert row["outcome"] == "exception", row
    assert row["bytesDone"] == 70_000, row
