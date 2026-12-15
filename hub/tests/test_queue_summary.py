"""RT-SUMMARY / RT-JOBS: the console's seven cards are table-wide facts.

Before this, the numbers were derived from whatever /api/jobs handed over, and
/api/jobs was one query per row plus a cookie/header unseal per row — 1.5-2.1 s
and 546 KB at 742 rows to render twenty. These tests pin the aggregate route,
the per-status reason roll-up that keeps a wall of failures from hiding the
expired rows, the paged read, and the fact that the lean read is the same rows
with less work done to them.
"""


def _enqueue(client, count, prefix):
    items = [
        {"itemId": f"{prefix}-{i}", "url": f"https://cdn.test/{prefix}{i}.mp4"}
        for i in range(count)
    ]
    response = client.post("/enqueue", json={"jobId": f"job-{prefix}", "items": items})
    assert response.status_code == 200, response.text
    return items


def test_summary_counts_the_whole_table_not_a_page(tmp_hub, pair_token):
    _enqueue(tmp_hub.client, 3, "ctl")           # control: rows exist at all
    body = tmp_hub.client.get("/api/summary").json()
    assert body["total"] >= 3
    assert body["statusCounts"].get("queued", 0) >= 3
    # Nothing has been handed to a browser yet, so the whole queue is "to present".
    assert body["toPresent"] == body["statusCounts"]["queued"]
    assert body["atBrowser"] == 0
    assert body["oldestUnpresentedAgeSec"] is not None


def test_summary_splits_the_queue_waiters(tmp_hub, pair_token):
    items = _enqueue(tmp_hub.client, 4, "split")
    tmp_hub.db.update_item(items[0]["itemId"], presentedAt="2026-12-14T10:00:00Z")
    tmp_hub.db.update_item(items[1]["itemId"], presentedAt="2026-12-14T10:00:01Z")
    body = tmp_hub.client.get("/api/summary").json()
    assert body["atBrowser"] == 2
    assert body["toPresent"] == body["statusCounts"]["queued"] - 2


def test_summary_reasons_roll_up_per_status(tmp_hub, pair_token):
    """A wall of failures must not crowd the expired reason out of the list."""
    failed = _enqueue(tmp_hub.client, 5, "fail")
    expired = _enqueue(tmp_hub.client, 2, "gone")
    for item in failed:
        tmp_hub.db.update_item(item["itemId"], status="failed",
                               errorClass="hub-offline", errorCode="http-410")
    for item in expired:
        # Real shape from the live hub: every expired row names its own file, so
        # the code never repeats and only the class aggregates.
        tmp_hub.db.update_item(item["itemId"], status="expired",
                               errorClass="missing-file",
                               errorCode=f"library cleanup: {item['itemId']}.mp4 absent")
    body = tmp_hub.client.get("/api/summary", params={"reasons": 3}).json()
    top_failed = [row for row in body["reasons"] if row["status"] == "failed"][0]
    assert top_failed["errorClass"] == "hub-offline"
    assert top_failed["errorCode"] == "http-410"
    assert top_failed["count"] >= 5
    top_expired = [row for row in body["reasons"] if row["status"] == "expired"][0]
    assert top_expired["errorClass"] == "missing-file"
    assert top_expired["count"] == 1
    assert body["classCounts"]["failed"][0] == {"errorClass": "hub-offline", "count": 5}
    assert body["classCounts"]["expired"][0] == {"errorClass": "missing-file", "count": 2}


def test_the_waiting_clock_ignores_urls_a_browser_already_holds(tmp_hub, pair_token):
    """RT-WAITING: the age described a URL nobody was waiting on.

    Live symptom, quoted from `hub status`: "oldest URL waiting for a browser:
    6m 7s" while every queued row was a clearnet cdn.gff.network/p/... file and
    four of them were already presented — so the clock was reading `MIN(created_at)`
    over ALL queued rows, presented included.
    """
    items = _enqueue(tmp_hub.client, 3, "wait")
    # Control: nothing presented yet, so the oldest queued row sets the age.
    body = tmp_hub.client.get("/api/summary").json()
    assert body["toPresent"] == 3 and body["atBrowser"] == 0
    assert body["oldestUnpresentedAgeSec"] is not None
    # Hand the OLDEST row to a browser and backdate it two hours. Under the old
    # SQL this is the row the age still came from; it must now be ignored.
    tmp_hub.db.conn.execute(
        "UPDATE items SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 hours') "
        "WHERE itemId = ?", (items[0]["itemId"],)).fetchone()
    tmp_hub.db.conn.commit()
    tmp_hub.db.update_item(items[0]["itemId"], presentedAt="2026-12-14T10:00:00Z")
    body = tmp_hub.client.get("/api/summary").json()
    assert body["atBrowser"] == 1 and body["toPresent"] == 2
    assert body["oldestUnpresentedAgeSec"] < 2 * 3600, body["oldestUnpresentedAgeSec"]
    # And when every queued URL is already at a browser there is no wait to clock.
    for item in items[1:]:
        tmp_hub.db.update_item(item["itemId"], presentedAt="2026-12-14T10:00:02Z")
    body = tmp_hub.client.get("/api/summary").json()
    assert body["toPresent"] == 0
    assert body["oldestUnpresentedAgeSec"] is None


def test_summary_needs_the_token(tmp_hub):
    client = tmp_hub.client
    client.headers.pop("authorization", None)
    client.headers.pop("origin", None)
    assert client.get("/api/summary").status_code in (401, 403)


def test_api_jobs_can_ask_for_the_newest_rows_only(tmp_hub, pair_token):
    _enqueue(tmp_hub.client, 3, "old")
    _enqueue(tmp_hub.client, 12, "late")
    rows = tmp_hub.client.get("/api/jobs", params={"limit": 5}).json()
    assert len(rows) == 5
    # The route's contract is newest-first (test_api_jobs_order pins it) and the
    # window is the newest five — so the page leads with the last thing the
    # operator enqueued, not with an arbitrary five from the burst.
    assert rows[0]["itemId"] == "late-11"
    assert rows[-1]["itemId"] == "late-7"
    # And the db layer keeps its own oldest-first contract for the same window.
    window = tmp_hub.db.list_items(latest=5)
    assert window[0]["itemId"] == "late-7" and window[-1]["itemId"] == "late-11"


def test_lean_rows_are_the_same_rows(tmp_hub, pair_token):
    """lean=True removes the decoding, not the data the scalars carry."""
    items = _enqueue(tmp_hub.client, 2, "lean")
    tmp_hub.db.update_item(items[0]["itemId"], ackedChunks=[0, 1], bytesDone=4096)
    full = tmp_hub.db.get_item(items[0]["itemId"])
    lean = {row["itemId"]: row for row in tmp_hub.db.list_items(lean=True)}[items[0]["itemId"]]
    for field in ("status", "url", "bytesDone", "priority", "errorClass"):
        assert lean[field] == full[field]
    # The point of lean: the JSON/sealed blobs stay exactly as stored. get_item
    # decodes ackedChunks into a list; the lean read leaves the stored string.
    assert full["ackedChunks"] == [0, 1]
    assert isinstance(lean["ackedChunks"], str) and "0" in lean["ackedChunks"]
