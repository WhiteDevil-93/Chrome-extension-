"""/api/summary has to name the host, not just the count.

RT-HOSTS: the operator's question was "why is failures skyrocketing on the hub?"
and the summary could answer it only with a reason -- 536 expired rows and
"http-410" say nothing about which host stopped honouring its signed links. The
reason list cannot carry this (each reason repeats across every host), so the
summary grows a per-status host ranking over a bounded window.
"""


def _enqueue(tmp_hub, items):
    r = tmp_hub.client.post("/enqueue", json={"jobId": "job-hosts", "items": items})
    assert r.status_code == 200, r.text


def test_hosts_rank_per_status_over_the_hosts_that_failed(tmp_hub, pair_token):
    """Control first: the rows are there, the summary is table-wide, and the
    ranking names the host instead of the reason."""
    _enqueue(tmp_hub, [
        {"itemId": "h-1", "url": "https://cdn.gff.network/a.mp4"},
        {"itemId": "h-2", "url": "https://cdn.gff.network/b.mp4"},
        {"itemId": "h-3", "url": "https://www.publisher-media.gff.media:443/c.mp4"},
        {"itemId": "h-4", "url": "https://cdn.gff.network/d.mp4"},
    ])
    for item_id in ("h-1", "h-2", "h-3"):
        tmp_hub.db.update_item(item_id, status="failed", errorClass="hub-offline")
    tmp_hub.db.update_item("h-4", status="expired", errorClass="expired-url")
    summary = tmp_hub.db.queue_summary()
    failed = summary["hosts"]["failed"]
    assert failed[0]["host"] == "cdn.gff.network"
    assert failed[0]["count"] == 2
    # normalize_host is the hub's own spelling: www. and :443 do not split a host.
    assert failed[1]["host"] == "publisher-media.gff.media"
    # Expired is its own ranking: a card that mixes the two statuses invents a
    # host that never failed.
    assert [row["host"] for row in summary["hosts"]["expired"]] == ["cdn.gff.network"]
    assert summary["hostWindow"] >= 1


def test_host_window_is_the_honest_bound(tmp_hub, pair_token):
    """The falsifier for the count: with window=2 only the newest two rows of
    that status are counted, and the answer says so."""
    _enqueue(tmp_hub, [
        {"itemId": "w-1", "url": "https://old.test/1.mp4"},
        {"itemId": "w-2", "url": "https://new.test/2.mp4"},
        {"itemId": "w-3", "url": "https://new.test/3.mp4"},
    ])
    for item_id in ("w-1", "w-2", "w-3"):
        tmp_hub.db.update_item(item_id, status="failed", errorClass="hub-offline")
    # updated_at is second-granular and three writes land in the same second, so
    # the recency order is pinned here rather than slept on: the window claims to
    # count the newest rows, and that claim needs a known newest row.
    for item_id, when in (("w-1", "2026-12-14T10:00:00Z"),
                          ("w-2", "2026-12-14T10:10:00Z"),
                          ("w-3", "2026-12-14T10:20:00Z")):
        tmp_hub.db.conn.execute("UPDATE items SET updated_at=? WHERE itemId=?", (when, item_id))
    tmp_hub.db.conn.commit()
    summary = tmp_hub.db.queue_summary(host_window=2)
    hosts = {row["host"]: row["count"] for row in summary["hosts"]["failed"]}
    assert hosts == {"new.test": 2}
    assert summary["hostWindow"] == 2


def test_no_failures_invents_no_host(tmp_hub, pair_token):
    summary = tmp_hub.db.queue_summary()
    assert summary["hosts"]["failed"] == []
    assert summary["hosts"]["expired"] == []


def test_api_summary_carries_the_hosts_over_the_wire(tmp_hub, pair_token):
    """The console reads what the route answers -- the RT-API lesson, applied to
    the new field on the day it lands rather than three commits later."""
    _enqueue(tmp_hub, [{"itemId": "s-1", "url": "https://cdn.gff.network/z.mp4"}])
    tmp_hub.db.update_item("s-1", status="failed", errorClass="hub-offline")
    payload = tmp_hub.client.get("/api/summary").json()
    assert "hosts" in payload and "hostWindow" in payload
    assert payload["hosts"]["failed"][0]["host"] == "cdn.gff.network"
