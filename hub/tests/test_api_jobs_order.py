"""The console caps its list at twenty rows, so the row order is a contract:
newest first, or everything an operator just enqueued hides behind the oldest
twenty. This pins the order at the route that feeds the console."""

from hub.db import HubDB


def _enqueue(tmp_hub, pair_token, count, prefix):
    items = [
        {"itemId": f"{prefix}-{i}", "url": f"https://cdn.test/{prefix}{i}.mp4"}
        for i in range(count)
    ]
    r = tmp_hub.client.post(
        "/enqueue",
        json={"jobId": f"job-{prefix}", "items": items}
    )
    assert r.status_code == 200
    return items


def test_api_jobs_returns_newest_first(tmp_hub, pair_token):
    _enqueue(tmp_hub, pair_token, 3, "old")
    _enqueue(tmp_hub, pair_token, 22, "new")
    rows = tmp_hub.client.get("/api/jobs").json()
    assert len(rows) >= 25
    # The last enqueued item leads; the first enqueued item trails.
    assert rows[0]["itemId"] == "new-21"
    assert rows[-1]["itemId"] == "old-0"


def test_api_jobs_needs_the_token(tmp_hub):
    client = tmp_hub.client
    client.headers.pop("authorization", None)
    client.headers.pop("origin", None)
    r = client.get("/api/jobs")
    assert r.status_code in (401, 403)