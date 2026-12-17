"""A presentation is a lease, not a claim (RT-LEASE).

presentedAt used to be permanent. A batch handed to a browser that then died, was
closed, or never opened its tabs left those URLs out of the waiting tally and out
of list_unpresented forever -- invisible in the queue, never dispensed again, the
same end state as "nothing downloaded". Nothing un-stamped them, so the failure was
silent in both directions: the tally looked clean and the queue looked empty.
"""


def _enqueue(tmp_hub, item_id, url=None):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": url or f"https://cdn.test/{item_id}.mp4"}]})
    assert r.status_code == 200, r.text


def test_a_fresh_presentation_is_not_a_stale_one(tmp_hub, pair_token):
    """Control: the hand-off removes the row from the tally, and a 30-minute lease
    does not reclaim a batch stamped a second ago."""
    _enqueue(tmp_hub, "L-1")
    assert tmp_hub.db.count_unpresented() == 1
    assert tmp_hub.db.mark_presented(["L-1"]) == 1
    assert tmp_hub.db.count_unpresented() == 0
    assert tmp_hub.db.reclaim_presented(lease_minutes=30) == 0
    assert tmp_hub.db.count_unpresented() == 0


def test_a_batch_the_browser_never_opened_comes_back(tmp_hub, pair_token):
    """The falsifier for the one-way door, at the store."""
    _enqueue(tmp_hub, "L-2")
    tmp_hub.db.mark_presented(["L-2"], when="2026-12-14T10:00:00Z")
    assert tmp_hub.db.list_unpresented(limit=3) == []
    assert tmp_hub.db.reclaim_presented(lease_minutes=30) == 1
    assert [it["itemId"] for it in tmp_hub.db.list_unpresented(limit=3)] == ["L-2"]
    assert tmp_hub.db.count_unpresented() == 1
    # Idempotent: a reclaimed row has no stamp left to expire.
    assert tmp_hub.db.reclaim_presented(lease_minutes=30) == 0


def test_a_row_that_left_the_queue_is_not_a_lost_handoff(tmp_hub, pair_token):
    """In flight is not lost: only a queued row loses the stamp."""
    _enqueue(tmp_hub, "L-3")
    tmp_hub.db.mark_presented(["L-3"], when="2026-12-14T10:00:00Z")
    tmp_hub.db.update_item("L-3", status="downloading")
    assert tmp_hub.db.reclaim_presented(lease_minutes=30) == 0
    tmp_hub.db.update_item("L-3", status="complete")
    assert tmp_hub.db.reclaim_presented(lease_minutes=30) == 0


def test_next_reports_the_reclaim_over_the_wire(tmp_hub, pair_token):
    """The falsifier at the route: the ask that reports the expired lease is the
    same ask that re-offers the URL, so a browser cannot starve on a stale mark."""
    _enqueue(tmp_hub, "L-4")
    tmp_hub.db.mark_presented(["L-4"], when="2026-12-14T10:00:00Z")
    first = tmp_hub.client.post("/next", json={"limit": 3}).json()
    assert first["reclaimed"] == 1
    assert [it["itemId"] for it in first["items"]] == ["L-4"]
    second = tmp_hub.client.post("/next", json={"limit": 3}).json()
    assert second["items"] == []
    assert second["reclaimed"] == 0


# ---------------------------------------------------------------- RT-STARVEDPAUSED


def _pause(tmp_hub, item_id, created_at=None):
    """Park a row paused and optionally backdate its created_at."""
    _enqueue(tmp_hub, item_id)
    tmp_hub.db.update_item(item_id, status="paused")
    if created_at:
        tmp_hub.db.conn.execute(
            "UPDATE items SET created_at = ? WHERE itemId = ?",
            (created_at, item_id))
        tmp_hub.db.conn.commit()


def test_a_starved_paused_row_comes_back(tmp_hub, pair_token):
    """The falsifier: a paused row never presented, old enough, is re-queued."""
    _pause(tmp_hub, "SP-1", created_at="2026-12-16T21:46:00Z")
    assert tmp_hub.db.get_item("SP-1")["status"] == "paused"
    assert tmp_hub.db.reclaim_stale_paused(age_minutes=30) == 1
    assert tmp_hub.db.get_item("SP-1")["status"] == "queued"
    # Idempotent: a re-queued row is no longer paused.
    assert tmp_hub.db.reclaim_stale_paused(age_minutes=30) == 0


def test_a_fresh_paused_row_is_left_alone(tmp_hub, pair_token):
    """Control: a paused row stamped a second ago is not stale."""
    _pause(tmp_hub, "SP-2")
    assert tmp_hub.db.reclaim_stale_paused(age_minutes=30) == 0
    assert tmp_hub.db.get_item("SP-2")["status"] == "paused"


def test_a_presented_paused_row_is_not_starved(tmp_hub, pair_token):
    """A paused row WITH a presentedAt stamp is a deferred-mint row the browser
    is working on — reclaim_presented handles that case, not this sweep."""
    _pause(tmp_hub, "SP-3", created_at="2026-12-16T21:46:00Z")
    tmp_hub.db.mark_presented(["SP-3"], when="2026-12-16T21:47:00Z")
    assert tmp_hub.db.reclaim_stale_paused(age_minutes=30) == 0
    assert tmp_hub.db.get_item("SP-3")["status"] == "paused"


def test_a_delegated_hold_survives_both_stale_sweeps(tmp_hub, pair_token):
    _pause(tmp_hub, "SP-DELEGATED", created_at="2026-12-16T21:46:00Z")
    tmp_hub.db.update_item("SP-DELEGATED", errorClass="delegated", errorCode="desktop")
    tmp_hub.db.mark_presented(["SP-DELEGATED"], when="2026-12-16T21:47:00Z")
    assert tmp_hub.db.reclaim_presented(lease_minutes=30) == 0
    tmp_hub.db.update_item("SP-DELEGATED", presentedAt=None)
    assert tmp_hub.db.reclaim_stale_paused(age_minutes=30) == 0
    row = tmp_hub.db.get_item("SP-DELEGATED")
    assert row["status"] == "paused"
    assert row["errorCode"] == "desktop"


def test_a_queued_row_is_not_paused(tmp_hub, pair_token):
    """The sweep only touches paused rows; a queued row is already in the pump."""
    _enqueue(tmp_hub, "SP-4")
    tmp_hub.db.conn.execute(
        "UPDATE items SET created_at = '2026-12-16T21:46:00Z' WHERE itemId = 'SP-4'")
    tmp_hub.db.conn.commit()
    assert tmp_hub.db.reclaim_stale_paused(age_minutes=30) == 0
    assert tmp_hub.db.get_item("SP-4")["status"] == "queued"
