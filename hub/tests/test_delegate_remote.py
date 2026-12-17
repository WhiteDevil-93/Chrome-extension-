def test_delegate_holds_a_queued_row_and_release_restores_it(tmp_hub, pair_token):
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-delegate",
        "items": [{"itemId": "item-delegate", "url": "https://cdn.test/video.mp4"}],
    })
    assert response.status_code == 200

    held = tmp_hub.client.post("/api/delegate", json={
        "itemId": "item-delegate", "target": "desktop"})
    assert held.status_code == 200, held.text
    assert held.json()["item"]["url"] == "https://cdn.test/video.mp4"
    row = tmp_hub.db.get_item("item-delegate")
    assert row["status"] == "paused"
    assert row["errorClass"] == "delegated"
    assert row["errorCode"] == "desktop"

    again = tmp_hub.client.post("/api/delegate", json={"itemId": "item-delegate"})
    assert again.status_code == 409
    assert again.json()["code"] == "item-not-queued"

    released = tmp_hub.client.post("/api/delegate/release",
                                     json={"itemId": "item-delegate"})
    assert released.status_code == 200, released.text
    row = tmp_hub.db.get_item("item-delegate")
    assert row["status"] == "queued"
    assert row["errorClass"] is None
    assert row["errorCode"] is None


def test_delegate_rejects_unknown_and_non_queued_rows(tmp_hub, pair_token):
    missing = tmp_hub.client.post("/api/delegate", json={"itemId": "missing"})
    assert missing.status_code == 404
    tmp_hub.app.state.worker_stop.set()
    tmp_hub.client.post("/enqueue", json={
        "jobId": "job-delegate-active",
        "items": [{"itemId": "item-active", "url": "https://cdn.test/a.mp4"}],
    })
    tmp_hub.db.update_item("item-active", status="downloading")
    response = tmp_hub.client.post("/api/delegate", json={"itemId": "item-active"})
    assert response.status_code == 409
    release = tmp_hub.client.post("/api/delegate/release", json={"itemId": "item-active"})
    assert release.status_code == 409
    assert release.json()["code"] == "item-not-delegated"


def test_expired_handoff_restores_expired_on_release(tmp_hub, pair_token):
    tmp_hub.app.state.worker_stop.set()
    tmp_hub.client.post("/enqueue", json={
        "jobId": "job-delegate-expired",
        "items": [{"itemId": "item-expired", "url": "https://cdn.test/dead.mp4"}],
    })
    tmp_hub.db.update_item("item-expired", status="expired")
    held = tmp_hub.client.post("/api/delegate", json={"itemId": "item-expired"})
    assert held.status_code == 200, held.text
    assert held.json()["previousStatus"] == "expired"
    assert tmp_hub.db.get_item("item-expired")["status"] == "paused"

    released = tmp_hub.client.post("/api/delegate/release", json={
        "itemId": "item-expired", "previousStatus": "expired"})
    assert released.status_code == 200, released.text
    assert tmp_hub.db.get_item("item-expired")["status"] == "expired"
