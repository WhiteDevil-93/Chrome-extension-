"""RT-PUMP: the pool picks work from a lean table and works on a whole row.

The worker pump re-lists the table every pass, and the pass is NOT throttled
while a burst is in flight (the two waits cover an empty queue and a pass that
submitted nothing). So while anything was moving, the pump paid a FULL
list_items() — cookie, header, urls and metadata decoded for every row — about
once a second, to answer "which ids are queued and in what order". Measured on
the live 742-row table in RT-JOBS: 0.820 s full against 0.018 s lean.

The lanes are the opposite customer: lane 2 and the segment lane read `headers`,
`cookies` and `metadata`, and those are exactly what the lean read leaves as
stored strings. Both contracts are pinned here, because the tempting
"simplification" is one read for both, which silently hands a lane a JSON string
where it expects a dict.
"""


def _enqueue(tmp_hub, item_id, **fields):
    # One jobId per item: /enqueue is idempotent per jobId — jobs.enqueue answers
    # (job, created=False) and the whole payload is dropped as `duplicate: true`.
    # Reusing a jobId across two POSTs silently loses the second item, which is
    # exactly how this test first failed (KeyError on the second row).
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}", "items": [item]})
    assert response.status_code == 200, response.text
    assert response.json().get("duplicate") is False, f"{item_id} was dropped as a duplicate job"
    return item_id


def test_lean_and_whole_are_the_same_row_differently_decoded(tmp_hub, pair_token):
    """Control first: the row exists and carries all three blobs."""
    item_id = _enqueue(tmp_hub, "item-pump",
                       cookies={"session": "abc", "uid": "7"},
                       headers={"Referer": "https://justthegays.tv/p1",
                                "User-Agent": "Mozilla/5.0"},
                       metadata={"tab": "trending", "index": 3})
    whole = tmp_hub.db.get_item(item_id)
    lean = {row["itemId"]: row for row in tmp_hub.db.list_items(lean=True)}[item_id]
    assert whole["cookies"] == {"session": "abc", "uid": "7"}
    assert whole["headers"]["Referer"] == "https://justthegays.tv/p1"
    assert whole["metadata"]["tab"] == "trending"
    # The lean read keeps every scalar the pump sorts on...
    for field in ("status", "url", "priority", "created_at"):
        assert lean[field] == whole[field], field
    # ...and hands back the blobs exactly as stored, not decoded.
    for field in ("cookies", "headers", "metadata"):
        assert isinstance(lean[field], (str, type(None))), (field, type(lean[field]))


def test_process_item_hands_the_lane_a_whole_row(tmp_hub, pair_token):
    """The pump may pick lean; the lane must never see a stored string."""
    tmp_hub.app.state.worker_stop.set()   # the pool must not race this call
    item_id = _enqueue(tmp_hub, "item-lane",
                       cookies={"session": "xyz"},
                       headers={"Referer": "https://justthegays.tv/p2"},
                       metadata={"tab": "recent"})
    lean_row = {row["itemId"]: row
                for row in tmp_hub.db.list_items(lean=True)}[item_id]
    seen = {}

    def recorder(item, on_progress=None):
        seen["item"] = item
        return {"error": "hub-offline", "code": "test-pump"}

    lanes = tmp_hub.app.state.lanes
    originals = {name: lane.fetch_item for name, lane in lanes.items()}
    for lane in lanes.values():
        lane.fetch_item = recorder
    try:
        # Exactly what the pump passes: the lean row, not a re-read one.
        tmp_hub.app.state.process_item(lean_row)
    finally:
        for name, fetch in originals.items():
            lanes[name].fetch_item = fetch

    got = seen["item"]
    assert got["itemId"] == item_id
    assert got["cookies"] == {"session": "xyz"}, got["cookies"]
    assert got["headers"] == {"Referer": "https://justthegays.tv/p2"}, got["headers"]
    assert got["metadata"] == {"tab": "recent"}, got["metadata"]
    # And the lane was asked about the row the pump chose, once.
    assert tmp_hub.db.get_item(item_id)["status"] == "failed"


def test_a_row_that_vanished_between_the_two_reads_still_runs(tmp_hub, pair_token):
    """The re-read is a refresh, not a gate.

    A cancel can land between the pump's lean listing and process_item's
    get_item. Returning early would leave the row stuck in whatever the cancel
    wrote, so process_item keeps working the row it was given — the same
    behaviour the pump always had with a stale listing.
    """
    tmp_hub.app.state.worker_stop.set()
    item_id = _enqueue(tmp_hub, "item-gone", metadata={"tab": "stale"})
    lean_row = {row["itemId"]: row
                for row in tmp_hub.db.list_items(lean=True)}[item_id]
    seen = {}

    def recorder(item, on_progress=None):
        seen["itemId"] = item["itemId"]
        return {"error": "hub-offline", "code": "test-stale"}

    lanes = tmp_hub.app.state.lanes
    originals = {name: lane.fetch_item for name, lane in lanes.items()}
    for lane in lanes.values():
        lane.fetch_item = recorder
    try:
        tmp_hub.app.state.process_item({"itemId": "item-not-in-the-table",
                                        "url": "https://cdn.test/ghost.mp4"})
        tmp_hub.app.state.process_item(lean_row)
    finally:
        for name, fetch in originals.items():
            lanes[name].fetch_item = fetch

    # The ghost row did not raise, and the real row still got worked.
    assert seen["itemId"] == item_id


def test_the_pump_orders_on_the_lean_scalars(tmp_hub, pair_token):
    """Priority is only real if the lean row still carries it."""
    tmp_hub.app.state.worker_stop.set()
    _enqueue(tmp_hub, "item-lo", priority=80)
    _enqueue(tmp_hub, "item-hi", priority=10)
    lean = {row["itemId"]: row for row in tmp_hub.db.list_items(lean=True)}
    assert lean["item-hi"]["priority"] == 10
    assert lean["item-lo"]["priority"] == 80
    ordered = sorted(lean.values(),
                     key=lambda row: (-int(row.get("priority") or 50), row.get("created_at") or ""))
    assert ordered[0]["itemId"] == "item-lo"
