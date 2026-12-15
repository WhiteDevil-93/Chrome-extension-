"""RT-RESTART: a hub restart was filing the operator's own restart as a site failure.

Measured on the live hub 2026-12-16, straight out of hub.db:

    failed  hub-offline  interrupted: hub stopped   n=4  bytes=215,156,224

Four rows, 205 MB of media already pulled through the Tor exit, all of them marked
`failed` for the one reason that can never be the host's fault — the process holding
the socket was stopped. The class is honest ("the hub was offline"); the verdict is
wrong for the operator, because `failed` means "push Retry" and the retry is certain
to be worth doing. Every graceful restart did this to whatever was live, and the
operator restarts the hub on purpose — 44 minutes before this measurement the boot
log recorded `reclaimed 3 item row(s) left mid-download by a stopped hub`.

`bytesDone` says what the failure threw away, and the throw is not theoretical: the
startup sweep keeps a `.part` for every NON-terminal row, so a row the reclaim
terminalised loses its partial file to the sweep and its retry Range-s from 0. The
205 MB was gone twice over — once as a verdict, once as bytes.

The fix is one selector at the right seam: rows that still carry the exact
class AND code the reclaim wrote go back to `queued`, before the sweep, so they keep
their `.part` and resume where they stopped.
"""

import pytest

STOPPED = "interrupted: hub stopped"


def _enqueue(tmp_hub, item_id, **fields):
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    return item_id


def _drive(tmp_hub, item_id, **fields):
    """Force a row into a terminal-looking state without running a lane."""
    tmp_hub.db.update_item(item_id, **fields)
    return tmp_hub.db.get_item(item_id)


# ---------------------------------------------------------------- controls first


def test_control_a_live_queue_is_untouched(tmp_hub):
    """Nothing to heal means nothing requeued, and nothing renamed."""
    _enqueue(tmp_hub, "ctrl-queued")
    _enqueue(tmp_hub, "ctrl-complete")
    _drive(tmp_hub, "ctrl-complete", status="complete", bytesDone=1234)
    assert tmp_hub.db.requeue_hub_stopped() == []
    assert tmp_hub.db.get_item("ctrl-queued")["status"] == "queued"
    done = tmp_hub.db.get_item("ctrl-complete")
    assert done["status"] == "complete" and done["bytesDone"] == 1234


def test_a_site_failure_under_the_same_class_is_not_resurrected(tmp_hub):
    """Falsifier on the code half. hub-offline/http-410 is a real failure of a
    dead link while the hub was offline; the class matches, the code does not, and
    requeueing it would just spend a request to learn the link is still dead."""
    _enqueue(tmp_hub, "site-410")
    _drive(tmp_hub, "site-410", status="failed", errorClass="hub-offline",
           errorCode="http-410")
    assert tmp_hub.db.requeue_hub_stopped() == []
    assert tmp_hub.db.get_item("site-410")["status"] == "failed"


def test_the_code_alone_is_not_enough(tmp_hub):
    """Falsifier on the class half, the same argument from the other side: some
    other authorizer that ever writes this wording must not get a free retry."""
    _enqueue(tmp_hub, "other-class")
    _drive(tmp_hub, "other-class", status="failed", errorClass="auth-wall",
           errorCode=STOPPED)
    assert tmp_hub.db.requeue_hub_stopped() == []
    assert tmp_hub.db.get_item("other-class")["status"] == "failed"


def test_a_paused_row_is_user_intent_and_never_matches(tmp_hub):
    """The reclaim docstring's own rule, pinned here so a future edit to the
    selector cannot quietly sweep paused rows into the queue."""
    _enqueue(tmp_hub, "user-paused")
    _drive(tmp_hub, "user-paused", status="paused", errorClass="hub-offline",
           errorCode=STOPPED)
    assert tmp_hub.db.requeue_hub_stopped() == []
    assert tmp_hub.db.get_item("user-paused")["status"] == "paused"


# ------------------------------------------------------------------- the behaviour


def test_the_rows_the_hub_itself_interrupted_go_back_to_queued(tmp_hub):
    ids = [_enqueue(tmp_hub, f"stopped-{n}") for n in range(3)]
    for iid in ids:
        _drive(tmp_hub, iid, status="failed", errorClass="hub-offline",
               errorCode=STOPPED, bytesDone=5000)
    requeued = tmp_hub.db.requeue_hub_stopped()
    assert sorted(r["itemId"] for r in requeued) == sorted(ids)
    for iid in ids:
        row = tmp_hub.db.get_item(iid)
        assert row["status"] == "queued", iid
        assert row["errorClass"] is None and row["errorCode"] is None, iid


def test_the_progress_survives_the_requeue(tmp_hub):
    """bytesDone is the whole point: a queued row that forgot its 5 MB would
    Range from 0 and re-pull what the exit already paid for."""
    _enqueue(tmp_hub, "bytes-keep")
    _drive(tmp_hub, "bytes-keep", status="failed", errorClass="hub-offline",
           errorCode=STOPPED, bytesDone=5_000_000)
    assert tmp_hub.db.requeue_hub_stopped()[0]["bytesDone"] == 5_000_000
    assert tmp_hub.db.get_item("bytes-keep")["bytesDone"] == 5_000_000


def test_the_try_counter_survives_so_the_row_does_not_get_new_lives(tmp_hub):
    """No max-attempts gate exists (grep: no max_attempts in hub/), so the counter
    is the only thing that says "this is try four". Requeueing must not launder it
    back to zero, or a doomed URL is retried forever across restarts."""
    _enqueue(tmp_hub, "fourth-try")
    _drive(tmp_hub, "fourth-try", status="failed", errorClass="hub-offline",
           errorCode=STOPPED, retryAttempt=3)
    tmp_hub.db.requeue_hub_stopped()
    assert tmp_hub.db.get_item("fourth-try")["retryAttempt"] == 3


def test_requeueing_twice_cannot_loop(tmp_hub):
    """The second boot must not see the same row again — it is `queued` now, so
    the selector has walked past it. Without this, every restart re-queues every
    ancient interruption and the queue grows forever."""
    _enqueue(tmp_hub, "once-only")
    _drive(tmp_hub, "once-only", status="failed", errorClass="hub-offline",
           errorCode=STOPPED, bytesDone=10)
    assert len(tmp_hub.db.requeue_hub_stopped()) == 1
    assert tmp_hub.db.requeue_hub_stopped() == []


# ------------------------------------------------------- the ordering, which is paid for


def _boot_shape(tmp_hub, rows):
    """Reproduce __main__'s boot order against the real DiskManager: reclaim,
    (optional) requeue, then the sweep with `keep` built exactly as boot builds it
    — the .part of every NON-terminal row. boot_server itself binds a port and
    tightens ACLs, which is more process than this claim needs."""
    tmp_hub.db.reclaim_stale_inflight()
    requeued = tmp_hub.db.requeue_hub_stopped() if rows.get("requeue") else []
    items = tmp_hub.db.list_items()
    terminal = ("complete", "failed", "expired", "cancelled")
    keep = {it["finalName"] for it in items
            if it.get("finalName") and it.get("status") not in terminal}
    return requeued, tmp_hub.disk.sweep_orphan_parts(keep, set())


@pytest.mark.parametrize("requeue", [False, True], ids=["sweep-first (before)", "requeue-first (after)"])
def test_the_requeue_before_the_sweep_is_what_saves_the_part(tmp_hub, requeue):
    """The resume claim, both sides of one flag. An interrupted row with 4 KB of
    .part on disk: terminalise it and the sweep deletes its partial; requeue it
    first and the partial survives, so the retry Range-s from 4096 instead of 0."""
    tmp_hub.app.state.worker_stop.set()   # the pool must not race the sweep
    item_id = _enqueue(tmp_hub, "part-holder")
    row = tmp_hub.db.get_item(item_id)
    subdir = tmp_hub.app.state.jobs.item_subdir(row)
    part = tmp_hub.disk.part_path(row["finalName"], subdir)
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"x" * 4096)
    # the row is in-flight, as it would be the moment the process died
    _drive(tmp_hub, item_id, status="downloading", bytesDone=4096)
    requeued, swept = _boot_shape(tmp_hub, {"requeue": requeue})
    if requeue:
        assert [r["itemId"] for r in requeued] == [item_id]
        assert tmp_hub.db.get_item(item_id)["status"] == "queued"
    else:
        assert requeued == []
        assert tmp_hub.db.get_item(item_id)["status"] == "failed"
    assert part.exists() is requeue, f"requeue={requeue}: {swept}"
    assert (len(swept["deleted"]) == 1) is (not requeue), swept
