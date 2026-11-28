"""Chunk push → ack → .part growth → resume-after-drop → sha256 attestation."""

import hashlib
import json


def _enqueue(tmp_hub, job_id="job-1", item_id="item-1", naming_hint="Presley elise"):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": job_id,
        "items": [{
            "itemId": item_id,
            "url": "https://cdn.example.com/v/Presley_elise.mp4",
            "namingHint": naming_hint,
            "laneTag": "page-tapped",
            "priority": 50,
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert r.status_code == 200
    return r.json()


def test_chunk_push_ack_and_part_growth(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    for i, size in enumerate([1024, 2048, 4096]):
        r = tmp_hub.client.post(f"/chunk/item-1/{i}", content=b"x" * size)
        assert r.status_code == 200
        body = r.json()
        assert body["chunkIndex"] == i
        assert body["bytesWritten"] == sum([1024, 2048, 4096][:i + 1])

    # .part on disk matches the acked bytes
    item = tmp_hub.db.get_item("item-1")
    part = tmp_hub.disk.part_path(item["finalName"])
    assert part.exists()
    assert part.stat().st_size == 1024 + 2048 + 4096


def test_chunk_resume_reports_durable_bytes(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    for i, size in enumerate([1024, 2048]):
        tmp_hub.client.post(f"/chunk/item-1/{i}", content=b"y" * size)

    r = tmp_hub.client.post("/chunk-resume", json={"type": "CHUNK_RESUME", "itemId": "item-1"})
    assert r.status_code == 200
    body = r.json()
    assert body["type"] == "CHUNK_RESUME_ACK"
    assert body["bytesWritten"] == 1024 + 2048


def test_chunk_resume_after_simulated_drop(tmp_hub, pair_token):
    """Simulated drop: hub dies mid-batch, restarts against the same DB.
    CHUNK_RESUME must report the durable offset — not restart from byte 0."""
    _enqueue(tmp_hub)
    tmp_hub.client.post("/chunk/item-1/0", content=b"z" * 1000)
    tmp_hub.client.post("/chunk/item-1/1", content=b"z" * 500)

    # simulate restart: build a NEW app against the SAME db + root
    import sys
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).parent.parent))
    from hub.db import HubDB
    from hub.disk import DiskManager
    from hub.telemetry import Telemetry
    from hub.auth import AuthManager
    from hub.app import make_app

    new_db = HubDB(tmp_hub.tmp / "hub.db")
    new_disk = DiskManager(Path(tmp_hub.config["root_dir"]))
    new_telemetry = Telemetry(new_db)
    new_auth = AuthManager(tmp_hub.config["token"], tmp_hub.config.get("paired_origin"), "whatever")
    new_app = make_app(config=tmp_hub.config, db=new_db, disk=new_disk,
                       telemetry=new_telemetry, auth=new_auth)

    # resume against the re-created app, in-process
    from fastapi.testclient import TestClient
    with TestClient(new_app) as client:
        client.headers["origin"] = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
        client.headers["authorization"] = f"Bearer {tmp_hub.config['token']}"
        r = client.post("/chunk-resume", json={"type": "CHUNK_RESUME", "itemId": "item-1"})
        assert r.status_code == 200
        body = r.json()
        assert body["bytesWritten"] == 1500  # NOT 0 — resume from durable offset


def test_complete_emits_sha256_attestation(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    payload = b"hello world" * 100
    r = tmp_hub.client.post("/chunk/item-1/0", content=payload)
    assert r.status_code == 200

    r = tmp_hub.client.post("/command", json={"type": "complete", "itemId": "item-1"})
    assert r.status_code == 200
    body = r.json()
    assert body["state"] == "complete"
    assert body["checksum"].startswith("sha256:")

    # the attestation matches the actual bytes on disk
    item = tmp_hub.db.get_item("item-1")
    final = tmp_hub.disk.final_path(item["finalName"])
    assert final.exists()
    h = hashlib.sha256(final.read_bytes()).hexdigest()
    assert body["checksum"] == f"sha256:{h}"


def test_cancel_naks_next_chunk(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    r = tmp_hub.client.post("/chunk/item-1/0", content=b"x" * 100)
    assert r.status_code == 200

    r = tmp_hub.client.post("/cancel", json={"itemId": "item-1"})
    assert r.status_code == 200
    assert r.json()["state"] == "cancelled"

    # next chunk push is NACKed
    r = tmp_hub.client.post("/chunk/item-1/1", content=b"y" * 100)
    assert r.status_code == 200
    assert r.json().get("cancelled") is True


def test_ledger_event_idempotent(tmp_hub, pair_token):
    _enqueue(tmp_hub)
    ev = {
        "ledgerId": "ledger-1",
        "jobId": "job-1",
        "itemId": "item-1",
        "stage": "dispatched",
        "ts": "2026-11-28T07:15:00Z",
        "laneTag": "page-tapped",
        "queueDepth": 3,
        "backpressure": 0,
    }
    r1 = tmp_hub.client.post("/ledger-events", json=ev)
    assert r1.status_code == 200
    r2 = tmp_hub.client.post("/ledger-events", json=ev)
    assert r2.status_code == 200
    # second insert is a no-op — same event id, created=false
    results = r2.json()["results"]
    assert results[0]["created"] is False


def test_enqueue_idempotent_on_jobId(tmp_hub, pair_token):
    _enqueue(tmp_hub, job_id="job-dup", item_id="item-dup")
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-dup",
        "items": [{"itemId": "item-dup-2", "url": "https://cdn.example.com/v/b.mp4",
                   "namingHint": "B", "laneTag": "server-safe", "priority": 50}],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["duplicate"] is True
