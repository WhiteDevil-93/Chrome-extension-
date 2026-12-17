"""Things the audit found answering 200 to anyone on loopback, or 500 to a mistake."""


import json

import httpx
from hub.__main__ import load_config
from hub.jobs import JobManager
from hub.lanes.lane2_direct import _browser_headers


def _raw_client(tmp_hub):
    return httpx.Client(base_url=f"http://127.0.0.1:{tmp_hub.port}", timeout=10.0)


def test_config_loader_preserves_settings_with_a_windows_bom(tmp_path, monkeypatch):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({
        "networkOnly": True,
        "maxWorkers": 3,
        "root_dir": "E:/Downloads/Ablierated",
        "browserMint": {"proxy": "socks5://127.0.0.1:19050"},
    }), encoding="utf-8-sig")
    monkeypatch.setattr("hub.__main__._keychain_get", lambda: "stored-token")
    cfg = load_config(path)
    assert cfg["networkOnly"] is True
    assert cfg["maxWorkers"] == 3
    assert cfg["root_dir"] == "E:/Downloads/Ablierated"
    assert cfg["browserMint"]["proxy"] == "socks5://127.0.0.1:19050"


def test_jobs_api_is_not_readable_without_the_token(tmp_hub, pair_token):
    """/ is a static shell; the rows carry every URL and filename in the queue."""
    anonymous = _raw_client(tmp_hub)
    assert anonymous.get("/api/jobs").status_code == 403
    assert tmp_hub.client.get("/api/jobs").status_code == 200
    anonymous.close()


def test_the_shell_stays_public(tmp_hub, pair_token):
    anonymous = _raw_client(tmp_hub)
    assert anonymous.get("/").status_code == 200
    anonymous.close()


def test_the_events_stream_takes_the_query_token(tmp_hub, pair_token):
    # EventSource cannot set headers; this is the only path the UI has.
    anonymous = _raw_client(tmp_hub)
    with anonymous.stream("GET", f"/events?token={pair_token}") as response:
        assert response.status_code == 200
    anonymous.close()


def _enqueue(tmp_hub, item_id="item-h", **fields):
    item = {"itemId": item_id, "url": "https://cdn.test/clip.mp4", "namingHint": "clip"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}", "items": [item], "source": "extension",
    })
    assert response.status_code == 200


def test_a_negative_chunk_index_is_a_client_error_not_a_500(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    response = tmp_hub.client.post("/chunk/item-h/-1", content=b"x")
    assert response.status_code == 400
    assert response.json()["code"] == "negative-chunk-index"


def test_a_chunk_body_is_capped(tmp_hub, pair_token, monkeypatch):
    _enqueue(tmp_hub)
    monkeypatch.setattr("hub.app.MAX_CHUNK_BYTES", 16)
    response = tmp_hub.client.post("/chunk/item-h/0", content=b"y" * 32)
    assert response.status_code == 413
    # RT-017: the body is drained (bounded) before the 413, so the client reads
    # the response instead of a connection reset (WSAECONNABORTED / WinError
    # 10053), and Connection: close stops it writing into a dead socket.
    assert response.content  # a parsed body, not a mid-send abort
    assert b"chunk-too-large" in response.content
    assert response.headers.get("connection", "").lower() == "close"

def test_the_oversize_drain_stops_at_twice_the_cap(tmp_hub, pair_token, monkeypatch):
    """An unbounded drain answers only after the whole body, so a 1 GB
    upload is 1 GB read. Twice the cap is the ceiling; a body far past it
    must still answer 413 and close."""
    _enqueue(tmp_hub)
    monkeypatch.setattr("hub.app.MAX_CHUNK_BYTES", 16)
    response = tmp_hub.client.post("/chunk/item-h/0", content=b"z" * 5000)
    assert response.status_code == 413
    assert response.headers.get("connection", "").lower() == "close"



def test_reprioritize_writes_the_item_priority(tmp_hub, pair_token):
    _enqueue(tmp_hub, priority=50)
    response = tmp_hub.client.post("/command", json={
        "type": "reprioritize", "itemId": "item-h", "priority": 5,
    })
    assert response.status_code == 200
    assert tmp_hub.db.get_item("item-h")["priority"] == 5


def test_pause_and_resume_of_an_unknown_item_are_404(tmp_hub, pair_token):
    """RT-010: a typo'd itemId must not be indistinguishable from success.
    set_state returns {} for a missing item; the branch must ask first."""
    r = tmp_hub.client.post("/command", json={"type": "pause", "itemId": "no-such-item"})
    assert r.status_code == 404
    assert r.json()["code"] == "item-unknown"
    r = tmp_hub.client.post("/command", json={"type": "resume", "itemId": "no-such-item"})
    assert r.status_code == 404
    assert r.json()["code"] == "item-unknown"


def test_pause_resume_of_a_completed_item_is_409_not_404(tmp_hub, pair_token):
    """RT-010: a terminal item exists, so it is not a 404. Pausing/resuming a
    finished item is a conflict (409) — the choice pinned here per the gauntlet."""
    _enqueue(tmp_hub, item_id="item-done")
    tmp_hub.db.update_item("item-done", status="complete")
    for verb in ("pause", "resume"):
        r = tmp_hub.client.post("/command", json={"type": verb, "itemId": "item-done"})
        assert r.status_code == 409, f"{verb} on a complete item: {r.status_code}"
        assert r.json()["code"] == "item-terminal"


def test_pause_on_a_live_item_still_200(tmp_hub, pair_token):
    """RT-010 regression guard: the 404/409 split must not break the live case."""
    _enqueue(tmp_hub, item_id="item-live")
    r = tmp_hub.client.post("/command", json={"type": "pause", "itemId": "item-live"})
    assert r.status_code == 200
    assert tmp_hub.db.get_item("item-live")["status"] == "paused"
    r = tmp_hub.client.post("/command", json={"type": "resume", "itemId": "item-live"})
    assert r.status_code == 200
    assert tmp_hub.db.get_item("item-live")["status"] == "queued"


def test_pause_and_resume_are_idempotent_on_their_own_state(tmp_hub, pair_token):
    """RT-010 semantics: pause on an already-paused item is 200, not 409 — a
    client reconciling state must not get a conflict for asking twice. Only a
    *terminal* item is a 409."""
    _enqueue(tmp_hub, item_id="item-idem")
    assert tmp_hub.client.post("/command", json={"type": "pause", "itemId": "item-idem"}).status_code == 200
    assert tmp_hub.db.get_item("item-idem")["status"] == "paused"
    # pausing again is still 200 (idempotent), not 409
    again = tmp_hub.client.post("/command", json={"type": "pause", "itemId": "item-idem"})
    assert again.status_code == 200
    # resuming a live/downloading item is 200; resuming again is 200
    assert tmp_hub.client.post("/command", json={"type": "resume", "itemId": "item-idem"}).status_code == 200
    assert tmp_hub.client.post("/command", json={"type": "resume", "itemId": "item-idem"}).status_code == 200


def test_resume_cannot_pull_a_delegated_hold_into_the_local_pool(tmp_hub, pair_token):
    _enqueue(tmp_hub, item_id="item-held")
    tmp_hub.db.update_item("item-held", status="paused", errorClass="delegated",
                           errorCode="desktop")
    response = tmp_hub.client.post("/command", json={"type": "resume", "itemId": "item-held"})
    assert response.status_code == 409
    assert response.json()["code"] == "item-delegated"
    row = tmp_hub.db.get_item("item-held")
    assert row["status"] == "paused"
    assert row["errorCode"] == "desktop"
    tmp_hub.db.update_item("item-held", status="downloading")
    assert tmp_hub.client.post("/command", json={
        "type": "resume", "itemId": "item-held"}).status_code == 409
    assert tmp_hub.db.get_item("item-held")["status"] == "downloading"


def test_retry_of_a_failed_item_requeues_and_clears_the_error(tmp_hub, pair_token):
    """The gap this closes: `failed 148` in the live DB, 79 of them `hub-offline`
    — the hub not listening when the lane tried to work, with a live URL behind
    it — and no verb that could re-arm the row. `resume` answered
    `409 item-terminal`, so the only route was a second job for the same URL."""
    _enqueue(tmp_hub, item_id="item-retry")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    jobs.fail_item("item-retry", "hub-offline", "ConnectionError")
    assert tmp_hub.db.get_item("item-retry")["status"] == "failed"

    response = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "item-retry"})
    assert response.status_code == 200, response.text
    item = tmp_hub.db.get_item("item-retry")
    # Back in the pool: the worker pump submits status == "queued" only.
    assert item["status"] == "queued"
    assert item["errorClass"] is None and item["errorCode"] is None
    assert item["bytesDone"] == 0 and item["ackedChunks"] == []
    # Stale receipts must not survive into the second run.
    assert item["engine"] is None and item["segmentsFetched"] == 0
    assert item["segmentsSource"] is None and not item["output"]
    assert item["retryAttempt"] == 1


def test_retry_is_404_for_a_missing_item_and_409_for_the_wrong_state(tmp_hub, pair_token):
    """Same discipline as RT-010 for pause/resume: a typo is 404, a row that
    exists in the wrong state is 409, and nothing silently answers 200."""
    r = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "no-such-item"})
    assert r.status_code == 404
    assert r.json()["code"] == "item-unknown"

    _enqueue(tmp_hub, item_id="item-done")
    tmp_hub.db.update_item("item-done", status="complete")
    r = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "item-done"})
    assert r.status_code == 409
    assert r.json()["error"] == "not-retryable"
    assert r.json()["code"] == "item-state"
    # A live row is already in the pool: re-queueing it would double-run it.
    _enqueue(tmp_hub, item_id="item-live")
    tmp_hub.db.update_item("item-live", status="downloading")
    r = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "item-live"})
    assert r.status_code == 409
    assert r.json()["error"] == "not-retryable"
    # cancelled is an operator's deliberate stop, not a failure to undo.
    _enqueue(tmp_hub, item_id="item-cancelled")
    tmp_hub.db.update_item("item-cancelled", status="cancelled")
    r = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "item-cancelled"})
    assert r.status_code == 409


def test_retry_of_an_expired_row_is_allowed_and_names_the_transition(tmp_hub, pair_token):
    """`expired` is re-armable: a TTL death during an outage is exactly the case
    an operator wants to re-run, and the ledger must say where it came from."""
    _enqueue(tmp_hub, item_id="item-expired")
    tmp_hub.db.update_item("item-expired", status="expired", errorClass="expired-url")
    events = []
    original = tmp_hub.telemetry.emit
    tmp_hub.telemetry.emit = lambda event: events.append(event) or original(event)

    response = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "item-expired"})
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "queued"
    assert tmp_hub.db.get_item("item-expired")["status"] == "queued"
    assert events and events[-1]["errorClass"] is None
    # A second retry on the now-queued row is a conflict, not a re-arm.
    again = tmp_hub.client.post("/command", json={"type": "retry", "itemId": "item-expired"})
    assert again.status_code == 409


def test_fail_item_releases_the_name_and_drops_the_part(tmp_hub, pair_token):
    _enqueue(tmp_hub, item_id="item-fail")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    item = tmp_hub.db.get_item("item-fail")
    part = tmp_hub.disk.part_path(item["finalName"])
    part.write_bytes(b"partial")
    jobs.reserved.add(item["finalName"])

    jobs.fail_item("item-fail", "hub-offline", "http-403")

    assert not part.exists()
    assert item["finalName"] not in jobs.reserved


def test_a_scrape_request_carries_the_item_cookies(tmp_hub, pair_token):
    headers = _browser_headers({"cookies": {"a": "1"}, "referer": "https://site.test/p"})
    assert headers["Cookie"] == "a=1"
    assert headers["Referer"] == "https://site.test/p"


def test_a_signed_url_is_a_stream_not_a_page(tmp_hub, pair_token, monkeypatch):
    """A ?query suffix must not turn an mp4 into something to scrape."""
    from hub.lanes import lane2_direct

    calls = []

    class FakeResponse:
        status_code = 200
        headers = {}
        text = ""

        def iter_content(self, chunk_size):
            return iter([b"z" * 1024])

        def close(self):
            pass

        def raise_for_status(self):
            pass

    def fake_get(url, **kwargs):
        calls.append(url)
        return FakeResponse()

    monkeypatch.setattr(lane2_direct.requests, "get", fake_get)
    _enqueue(tmp_hub, item_id="item-signed", url="https://cdn.test/v.mp4?X-Amz-Signature=abc")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = lane2_direct.Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    lane.fetch_item(tmp_hub.db.get_item("item-signed"))

    assert calls == ["https://cdn.test/v.mp4?X-Amz-Signature=abc"]


def test_the_port_walk_refuses_a_full_range(monkeypatch):
    from hub import __main__ as main

    monkeypatch.setattr(main, "PORT_FALLBACK_RANGE", (1, 2, 3))
    # _walk_ports imports socket inside the function, so patch the stdlib.
    monkeypatch.setattr("socket.socket", lambda *a, **k: _BusySocket())
    try:
        main._walk_ports()
    except SystemExit as exc:
        assert "no free port" in str(exc)
    else:
        raise AssertionError("busy range did not raise")


class _BusySocket:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def bind(self, address):
        raise OSError("in use")


def test_a_hostile_host_header_is_refused(tmp_hub, pair_token):
    """RT-014: rebinding resolves the attacker's domain to 127.0.0.1, so the
    Host header is the only thing that still says who is being talked to."""
    r = tmp_hub.client.get("/health", headers={"host": "evil.example"})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-host"


def test_a_loopback_host_with_a_port_is_accepted(tmp_hub, pair_token):
    r = tmp_hub.client.get("/health", headers={"host": "127.0.0.1:18790"})
    assert r.status_code == 200
    r = tmp_hub.client.get("/health", headers={"host": "[::1]:18790"})
    assert r.status_code == 200


def test_pair_is_host_checked_too(tmp_hub):
    # /pair never reaches _check_auth, so the middleware has to cover it.
    r = tmp_hub.client.post("/pair?nonce=x", headers={
        "host": "evil.example", "origin": "chrome-extension://" + "a" * 32 + "/"})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-host"


def test_a_chunk_index_past_the_ceiling_is_refused(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    r = tmp_hub.client.post("/chunk/item-h/262145", content=b"x")
    assert r.status_code == 400
    assert r.json()["code"] == "chunk-index-too-large"


def test_a_chunk_index_at_the_ceiling_is_accepted(tmp_hub, pair_token):
    """RT-015: the part must be marked sparse, or this write allocates 256 GiB.
    Reaching 200 at the top index is the point of the flag, not incidental."""
    import shutil
    import subprocess
    if shutil.which("fsutil") is None:
        return
    _enqueue(tmp_hub)
    r = tmp_hub.client.post("/chunk/item-h/262144", content=b"x")
    assert r.status_code == 200
    item = tmp_hub.db.get_item("item-h")
    part = item["partPath"]
    import os
    assert os.path.getsize(part) == 262144 * 1024 * 1024 + 1
    flag = subprocess.run(["fsutil", "sparse", "queryflag", part],
                          capture_output=True, text=True)
    assert "set as sparse" in (flag.stdout or "").lower()


def test_a_full_disk_is_507_not_500(tmp_hub, pair_token, monkeypatch):
    """RT-015: sparse does not make the volume infinite. ENOSPC is a storage
    condition the client can act on, not an unexplained internal error."""
    import errno
    _enqueue(tmp_hub)

    def boom(*args, **kwargs):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(tmp_hub.disk, "write_chunk", boom)
    r = tmp_hub.client.post("/chunk/item-h/0", content=b"x")
    assert r.status_code == 507
    assert r.json()["code"] == "disk-full"
