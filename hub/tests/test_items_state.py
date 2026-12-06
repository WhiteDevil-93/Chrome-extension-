"""The reconcile lane: the worker asks what became of its parked hub-queued
rows, because the event stream that settles them died with a restart. These
pin the shape the ask answers with — the same event shape the stream feeds."""

from hub.db import HubDB  # noqa: F401  (shape guard: items columns live in db.py)


def test_items_state_returns_the_event_shape(tmp_hub, pair_token):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-reconcile",
        "items": [{"itemId": "item-parked", "url": "https://cdn.test/a.mp4"}]
    })
    assert r.status_code == 200

    r = tmp_hub.client.post("/items/state", json={"itemIds": ["item-parked", "item-gone"]})
    assert r.status_code == 200
    events = r.json()["events"]
    assert len(events) == 1
    event = events[0]
    assert event["itemId"] == "item-parked"
    assert event["jobId"] == "job-reconcile"
    assert event["state"] == "queued"
    # A queued row names no landing path; the stream's terminal events do.
    assert "finalPath" not in event


def test_items_state_needs_the_token(tmp_hub):
    client = tmp_hub.client
    client.headers.pop("authorization", None)
    r = client.post("/items/state", json={"itemIds": ["item-x"]})
    assert r.status_code in (401, 403)


def test_items_state_rejects_a_malformed_body(tmp_hub, pair_token):
    r = tmp_hub.client.post("/items/state", content=b"not json",
                            headers={"content-type": "application/json"})
    assert r.status_code == 400
    assert r.json()["code"] == "items-state-invalid"