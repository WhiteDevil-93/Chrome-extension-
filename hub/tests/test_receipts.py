"""GP P4: a complete row's receipt is trusted only while its bytes agree with
disk. Stale receipts (deleted or tampered files) invalidate and retry instead
of suppressing a re-fetch forever."""

from __future__ import annotations

from hub.jobs import JobManager


def _enqueue(tmp_hub, url: str) -> str:
    item_id = f"item-receipt-{url.rsplit('/', 1)[-1]}"
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-receipts-{item_id}",
        "items": [{"itemId": item_id, "url": url, "namingHint": "receipt-demo"}],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert response.status_code == 200, response.text
    return item_id


def _complete_row(tmp_hub, jobs, item_id, payload: bytes):
    final = tmp_hub.disk.final_path(f"{item_id}.mp4", subdir="Downloads")
    final.parent.mkdir(parents=True, exist_ok=True)
    final.write_bytes(payload)
    tmp_hub.db.update_item(
        item_id,
        status="complete",
        checksum=tmp_hub.disk.sha256_file(final),
        output=str(final),
        bytesDone=len(payload),
    )
    return final


def test_receipt_trusts_disk_until_the_bytes_move(tmp_hub):
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    item_id = _enqueue(tmp_hub, "https://cdn.test/receipt/one.mp4")
    final = _complete_row(tmp_hub, jobs, item_id, b"original-bytes")

    assert jobs.verify_receipt(tmp_hub.db.get_item(item_id)) is True

    # Tampered: same name, different bytes — the receipt is stale.
    final.write_bytes(b"tampered-bytes-longer")
    assert jobs.verify_receipt(tmp_hub.db.get_item(item_id)) is False
    stale = jobs.invalidate_stale_receipts()
    assert stale == [item_id]
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "queued"
    assert row["checksum"] is None

    # A fresh row whose bytes agree stays complete through the sweep.
    second = _enqueue(tmp_hub, "https://cdn.test/receipt/two.mp4")
    _complete_row(tmp_hub, jobs, second, b"second-bytes")
    assert jobs.invalidate_stale_receipts() == []
    assert tmp_hub.db.get_item(second)["status"] == "complete"


def test_missing_file_invalidates_instead_of_hiding(tmp_hub):
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    item_id = _enqueue(tmp_hub, "https://cdn.test/receipt/three.mp4")
    final = _complete_row(tmp_hub, jobs, item_id, b"gone-soon")
    final.unlink()
    assert jobs.verify_receipt(tmp_hub.db.get_item(item_id)) is False
    assert jobs.invalidate_stale_receipts() == [item_id]
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "queued"
    assert row["checksum"] is None