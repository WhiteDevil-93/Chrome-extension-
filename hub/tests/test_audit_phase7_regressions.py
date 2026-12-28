"""Phase 7 hub read, retention, throughput, cache, and status controls."""
from __future__ import annotations

import hub.binaries as binaries


def _enqueue(tmp_hub, item_id="item-phase7", job_id="job-phase7"):
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": job_id,
        "items": [{"itemId": item_id, "url": "https://cdn.test/video.mp4"}],
        "source": "extension",
    })
    assert response.status_code == 200, response.text
    return tmp_hub.db.get_item(item_id)


def test_list_reads_are_set_based_not_per_row(tmp_hub, pair_token):
    _enqueue(tmp_hub, "item-list-a", "job-list-a")
    _enqueue(tmp_hub, "item-list-b", "job-list-b")
    statements = []
    tmp_hub.db.conn._sqlite.set_trace_callback(statements.append)
    try:
        assert len(tmp_hub.db.list_jobs()) == 2
        assert len(tmp_hub.db.list_active_items()) == 2
    finally:
        tmp_hub.db.conn._sqlite.set_trace_callback(None)
    selects = [sql for sql in statements if sql.lstrip().upper().startswith("SELECT")]
    assert len(selects) == 2, selects


def test_prune_deletes_attempt_history_with_its_item(tmp_hub, pair_token):
    item = _enqueue(tmp_hub)
    tmp_hub.db.record_attempt(item["itemId"], outcome="failed", lane="Lane2Direct")
    tmp_hub.db.update_item(item["itemId"], status="expired")
    assert tmp_hub.db.list_attempts(item["itemId"])
    result = tmp_hub.db.prune_expired(("expired",))
    assert result["itemsPruned"] == 1
    assert tmp_hub.db.list_attempts(item["itemId"]) == []


def test_throughput_timed_rows_require_bytes_and_duration(tmp_hub, pair_token):
    first = _enqueue(tmp_hub, "item-timed-a", "job-timed-a")
    second = _enqueue(tmp_hub, "item-timed-b", "job-timed-b")
    tmp_hub.db.update_item(first["itemId"], bytesDone=0, durationMs=1000)
    tmp_hub.db.update_item(second["itemId"], bytesDone=100, durationMs=1000)
    answer = tmp_hub.db.host_throughput()
    assert answer["durationRows"] == 2
    assert answer["timedRows"] == 1


def test_binary_probe_cache_has_refresh_and_invalidation(monkeypatch):
    binaries.invalidate_binary_cache()
    calls = []

    def resolve(tool):
        calls.append(tool)
        return f"/tools/{tool}"

    monkeypatch.setattr(binaries, "_resolve", resolve)
    try:
        first = binaries.probe_binaries()
        second = binaries.probe_binaries()
        assert first == second
        assert len(calls) == 4, calls
        binaries.probe_binaries(refresh=True)
        assert len(calls) == 8, calls
        binaries.invalidate_binary_cache()
        binaries.probe_binaries()
        assert len(calls) == 12, calls
    finally:
        binaries.invalidate_binary_cache()


def test_skipped_status_can_be_retried(tmp_hub, pair_token):
    item = _enqueue(tmp_hub)
    tmp_hub.db.update_item(item["itemId"], status="skipped", finalName="skipped.mp4")
    response = tmp_hub.client.post("/api/retry", json={"itemIds": [item["itemId"]]})
    assert response.status_code == 200, response.text
    assert response.json()["count"] == 1
    row = tmp_hub.db.get_item(item["itemId"])
    assert row["status"] == "queued"
    assert row["retryAttempt"] == 1
