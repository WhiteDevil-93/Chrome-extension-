"""RT-BULK: one click, N rows — and the hub never decides what counts as recoverable.

retry_item (the verb) and RT-RETRY (the console finally calling it) made a dead
row re-armable in place. The live table still held 202 `failed` and 67 `expired`
rows, which at one click per row is 269 clicks to do the same thing 269 times.
The bulk verb exists so the operator's scope — the filter they are looking at —
is the batch. Everything here goes through POST /api/retry rather than the
method, because the route is what the console touches and the shape of the
answer is the contract.

Three properties make a bulk click safe to press:

  * per item, not transactional — one refused row must not roll back the rest;
  * the refusal names the state that blocked it, so the console can report
    "re-armed 12, refused 3" instead of a bare ok;
  * a row re-armed twice is still one row with one filename — the property the
    old clone path broke (62 `retry-*` clones, one file three `retry-` deep).
"""


def _enqueue(client, count, prefix):
    items = [
        {"itemId": f"{prefix}-{i}", "url": f"https://cdn.test/{prefix}{i}.mp4"}
        for i in range(count)
    ]
    response = client.post("/enqueue", json={"jobId": f"job-{prefix}", "items": items})
    assert response.status_code == 200, response.text
    return items


def _settle(tmp_hub, item, status, **fields):
    """Move a row to a terminal state without running a lane.

    The lane path is pinned elsewhere (test_expired_url drives a real 410
    through the pool); this file is about the re-arm, so the state is stated.
    finalName is set because retry_item reserves it, and a bulk click that lost
    the name would be the clone bug at scale.
    """
    tmp_hub.db.update_item(item["itemId"], status=status,
                           finalName=f"{item['itemId']}.mp4", **fields)


def _stop_pool(tmp_hub):
    # The pool thread picks up anything that lands in `queued`; these tests read
    # the row straight back, so a pool pass must not be able to race them.
    tmp_hub.app.state.worker_stop.set()


def test_bulk_retries_failed_and_expired_together(tmp_hub, pair_token):
    """Control first: the rows exist, are terminal, and are in two states."""
    _stop_pool(tmp_hub)
    failed = _enqueue(tmp_hub.client, 2, "ctlf")
    gone = _enqueue(tmp_hub.client, 1, "ctlx")
    for item in failed:
        _settle(tmp_hub, item, "failed", errorClass="hub-offline", errorCode="http-403")
    _settle(tmp_hub, gone[0], "expired", errorClass="expired-url", errorCode="http-410")
    assert tmp_hub.db.get_item(failed[0]["itemId"])["status"] == "failed"
    ids = [failed[0]["itemId"], failed[1]["itemId"], gone[0]["itemId"]]
    body = tmp_hub.client.post("/api/retry", json={"itemIds": ids}).json()
    assert body["count"] == 3, body
    assert body["refused"] == [] and body["missing"] == []
    for itemId in ids:
        item = tmp_hub.db.get_item(itemId)
        assert item["status"] == "queued", itemId
        assert item["retryAttempt"] == 1, itemId
        # RT-RETRY's promise, at bulk scale: the row keeps its own name.
        assert item["finalName"] == f"{itemId}.mp4", itemId
        assert item["errorClass"] is None and item["errorCode"] is None, itemId


def test_auth_wall_retry_uses_the_stored_source_page(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-page-retry",
        "items": [{
            "itemId": "item-page-retry",
            "url": "https://cdn.test/old-signed.mp4",
            "pageUrl": "https://site.test/watch/1",
            "referer": "https://site.test/watch/1",
        }],
    })
    assert response.status_code == 200, response.text
    tmp_hub.db.update_item(
        "item-page-retry", status="failed", finalName="item-page-retry.mp4",
        errorClass="auth-wall", errorCode="http-403")

    body = tmp_hub.client.post("/api/retry", json={
        "itemIds": ["item-page-retry"]}).json()

    assert body["count"] == 1, body
    row = tmp_hub.db.get_item("item-page-retry")
    assert row["status"] == "queued", row
    assert row["url"] == "https://site.test/watch/1", row
    assert row["referer"] == "https://site.test/watch/1", row
    assert row["retryAttempt"] == 1, row


def test_expired_retry_uses_the_stored_source_page(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-expired-page-retry",
        "items": [{
            "itemId": "item-expired-page-retry",
            "url": "https://cdn.test/old-signed.mp4",
            "pageUrl": "https://site.test/watch/expired",
            "referer": "https://site.test/watch/expired",
        }],
    })
    assert response.status_code == 200, response.text
    tmp_hub.db.update_item(
        "item-expired-page-retry", status="expired", finalName="item-expired-page-retry.mp4",
        errorClass="expired-url", errorCode="http-410")

    body = tmp_hub.client.post("/api/retry", json={
        "itemIds": ["item-expired-page-retry"]}).json()

    assert body["count"] == 1, body
    row = tmp_hub.db.get_item("item-expired-page-retry")
    assert row["status"] == "queued", row
    assert row["url"] == "https://site.test/watch/expired", row
    assert row["referer"] == "https://site.test/watch/expired", row


def test_paused_same_url_release_uses_the_source_page(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-paused-mint",
        "items": [{
            "itemId": "item-paused-mint",
            "url": "https://cdn.test/old-signed.mp4",
            "pageUrl": "https://site.test/watch/mint",
            "referer": "https://site.test/watch/mint",
        }],
        "deferred": True,
    })
    assert response.status_code == 200, response.text
    assert tmp_hub.db.get_item("item-paused-mint")["status"] == "paused"

    same = tmp_hub.client.post("/remint", json={
        "itemId": "item-paused-mint", "url": "https://cdn.test/old-signed.mp4"})
    assert same.status_code == 200, same.text
    assert same.json()["released"] is True, same.json()
    row = tmp_hub.db.get_item("item-paused-mint")
    assert row["status"] == "queued", row
    assert row["url"] == "https://site.test/watch/mint", row


def test_paused_fresh_url_release_uses_the_fresh_url(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-paused-fresh",
        "items": [{
            "itemId": "item-paused-fresh",
            "url": "https://cdn.test/old-signed.mp4",
            "pageUrl": "https://site.test/watch/fresh",
            "referer": "https://site.test/watch/fresh",
        }],
        "deferred": True,
    })
    assert response.status_code == 200, response.text

    fresh = tmp_hub.client.post("/remint", json={
        "itemId": "item-paused-fresh", "url": "https://cdn.test/fresh-signed.mp4"})
    assert fresh.status_code == 200, fresh.text
    assert fresh.json()["released"] is True, fresh.json()
    assert tmp_hub.db.get_item("item-paused-fresh")["url"] == "https://cdn.test/fresh-signed.mp4"


def test_page_retry_clears_stale_lane_tag(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-lane-retry",
        "items": [{
            "itemId": "item-lane-retry",
            "url": "https://cdn.test/old-signed.mp4",
            "pageUrl": "https://site.test/watch/lane",
            "lane": "widepipe",
        }],
    })
    assert response.status_code == 200, response.text
    tmp_hub.db.update_item(
        "item-lane-retry", status="expired", finalName="item-lane-retry.mp4",
        errorClass="expired-url", errorCode="http-410", lane="widepipe")

    body = tmp_hub.client.post("/api/retry", json={
        "itemIds": ["item-lane-retry"]}).json()

    assert body["count"] == 1, body
    row = tmp_hub.db.get_item("item-lane-retry")
    assert row["url"] == "https://site.test/watch/lane", row
    assert row["lane"] == "server-safe", row


def test_media_retry_preserves_explicit_lane(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-media-lane-retry",
        "items": [{
            "itemId": "item-media-lane-retry",
            "url": "https://cdn.test/old-signed.mp4",
            "lane": "advanced",
        }],
    })
    assert response.status_code == 200, response.text
    tmp_hub.db.update_item(
        "item-media-lane-retry", status="failed", finalName="item-media-lane-retry.mp4",
        errorClass="auth-wall", errorCode="http-403", lane="advanced")

    body = tmp_hub.client.post("/api/retry", json={
        "itemIds": ["item-media-lane-retry"]}).json()

    assert body["count"] == 1, body
    row = tmp_hub.db.get_item("item-media-lane-retry")
    assert row["url"] == "https://cdn.test/old-signed.mp4", row
    assert row["lane"] == "advanced", row


def test_a_refused_row_does_not_roll_back_the_batch(tmp_hub, pair_token):
    """Per item, not transactional — and the refusal says why."""
    _stop_pool(tmp_hub)
    dead = _enqueue(tmp_hub.client, 1, "perfd")
    waiting = _enqueue(tmp_hub.client, 1, "perfq")
    done = _enqueue(tmp_hub.client, 1, "perfc")
    _settle(tmp_hub, dead[0], "failed")
    _settle(tmp_hub, done[0], "complete")
    body = tmp_hub.client.post("/api/retry", json={
        "itemIds": [dead[0]["itemId"], waiting[0]["itemId"], done[0]["itemId"], "item-nowhere"]
    }).json()
    assert body["retried"] == [dead[0]["itemId"]]
    reasons = {row["itemId"]: row["reason"] for row in body["refused"]}
    assert set(reasons) == {waiting[0]["itemId"], done[0]["itemId"]}
    assert reasons[waiting[0]["itemId"]] == "not-retryable: queued"
    assert reasons[done[0]["itemId"]] == "not-retryable: complete"
    assert body["missing"] == ["item-nowhere"]
    # A sibling's refusal never touched the live row or the finished one.
    assert tmp_hub.db.get_item(waiting[0]["itemId"])["status"] == "queued"
    # Never re-armed, so the counter never moved: the column is 0 or never set.
    assert tmp_hub.db.get_item(waiting[0]["itemId"])["retryAttempt"] in (0, None)
    assert tmp_hub.db.get_item(done[0]["itemId"])["status"] == "complete"


def test_two_bulk_clicks_still_leave_one_row(tmp_hub, pair_token):
    """The clone bug, told from the bulk side: the counter moves, the table does not grow."""
    _stop_pool(tmp_hub)
    items = _enqueue(tmp_hub.client, 2, "twice")
    for item in items:
        _settle(tmp_hub, item, "failed")
    ids = [item["itemId"] for item in items]
    first = tmp_hub.client.post("/api/retry", json={"itemIds": ids}).json()
    assert first["count"] == 2
    for item in items:
        _settle(tmp_hub, item, "failed")
    # A caller that sends the same id twice gets it re-armed once.
    second = tmp_hub.client.post("/api/retry", json={"itemIds": ids + ids}).json()
    assert second["count"] == 2
    assert second["requested"] == 2, "duplicates must not be counted twice"
    rows = tmp_hub.db.list_items()
    for item in items:
        row = tmp_hub.db.get_item(item["itemId"])
        assert row["retryAttempt"] == 2, item["itemId"]
        assert not str(row["finalName"]).startswith("retry-"), row["finalName"]
    # And no clone was born anywhere in the table.
    assert not [row for row in rows if str(row["itemId"]).startswith("retry-")]


def test_empty_and_garbage_requests_are_refused_before_the_queue_moves(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    client = tmp_hub.client
    refused = client.post("/api/retry", json={"itemIds": []})
    assert refused.status_code == 400
    assert refused.json()["code"] == "retry-no-items"
    assert client.post("/api/retry", json={}).json()["code"] == "retry-no-items"
    # A bare string would make retry_item re-arm one character at a time.
    assert client.post("/api/retry", json={"itemIds": "item-1"}).json()["code"] == "retry-no-items"
    over = client.post("/api/retry", json={"itemIds": [f"item-{n}" for n in range(1001)]})
    assert over.status_code == 400
    assert over.json()["code"] == "retry-too-many"


def test_the_bulk_route_reports_what_happened(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    dead = _enqueue(tmp_hub.client, 2, "rte")
    live = _enqueue(tmp_hub.client, 1, "rtl")
    for item in dead:
        _settle(tmp_hub, item, "failed")
    response = tmp_hub.client.post("/api/retry", json={
        "itemIds": [dead[0]["itemId"], dead[1]["itemId"], live[0]["itemId"], "nope"]
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["count"] == 2
    assert sorted(body["retried"]) == sorted([dead[0]["itemId"], dead[1]["itemId"]])
    assert len(body["refused"]) == 1 and body["missing"] == ["nope"]
    # The response is not the evidence: the rows moved.
    assert all(tmp_hub.db.get_item(item["itemId"])["status"] == "queued" for item in dead)


def test_the_bulk_route_is_not_public(tmp_hub):
    """The shell at "/" is public; a verb that moves the queue is not."""
    client = tmp_hub.client
    client.headers.pop("authorization", None)
    client.headers.pop("origin", None)
    response = client.post("/api/retry", json={"itemIds": ["anything"]})
    assert response.status_code in (401, 403), response.status_code


def test_retry_clears_all_resume_evidence(tmp_hub, pair_token):
    _stop_pool(tmp_hub)
    item = _enqueue(tmp_hub.client, 1, "resume-evidence")[0]
    item_id = item["itemId"]
    tmp_hub.db.update_item(
        item_id,
        status="failed",
        bytesDone=100,
        bytesTotal=100,
        ackedChunks=[{"index": 0, "byteLength": 100}],
        partPath="old.part",
        output="old.mp4",
        checksum="old",
        engine="old",
        executed=1,
        segmentsFetched=2,
        segmentsSource="old",
        startedAt="old",
        durationMs=5,
        request="old",
        route="old",
        offeredProxy="old",
        presentedAt="old",
    )
    tmp_hub.app.state.jobs.retry_item(item_id)
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "queued"
    assert row["bytesDone"] == 0
    assert row["ackedChunks"] == []
    assert row["executed"] in (0, None)
    assert row["segmentsFetched"] in (0, None)
    for field in ("bytesTotal", "partPath", "output", "checksum", "engine",
                  "segmentsSource", "startedAt", "durationMs", "request",
                  "route", "offeredProxy", "presentedAt"):
        assert row[field] is None, (field, row[field])
