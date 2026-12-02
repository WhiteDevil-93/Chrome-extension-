"""Boot reclaim: a hub that died mid-job must not leave rows hanging in the
queue — in-flight rows become retryable failures, intended states keep their own."""

from hub.db import HubDB

OLD = "2026-01-01T00:00:00Z"
CUTOFF = "2026-06-01T00:00:00Z"


def _seed(tmp_path):
    """One row per interesting status, all stamped in the past."""
    db = HubDB(tmp_path / "hub.db")
    assert db.create_job({
        "jobId": "job-mix",
        "created_at": OLD,
        "updated_at": OLD,
        "lane": "server-safe",
    })
    for i, status in enumerate(
        ("downloading", "connecting", "resuming", "queued", "paused", "complete")
    ):
        assert db.create_item({
            "itemId": f"item-{status}",
            "jobId": "job-mix",
            "url": f"https://example.invalid/{i}.mp4",
            "lane": "server-safe",
            "status": status,
            "bytesDone": 512,
            "created_at": OLD,
            "updated_at": OLD,
        })
    return db


def test_reclaim_fails_only_inflight(tmp_path):
    db = _seed(tmp_path)

    reclaimed = db.reclaim_stale_inflight()
    assert set(reclaimed) == {"item-downloading", "item-connecting", "item-resuming"}

    for iid in reclaimed:
        row = db.get_item(iid)
        assert row["status"] == "failed"
        assert row["errorClass"] == "hub-offline"
        assert row["errorCode"] == "interrupted: hub stopped"

    # intended states are untouched: queued is re-picked anyway, paused is user
    # intent, complete already landed
    for iid, status in (("item-queued", "queued"), ("item-paused", "paused"), ("item-complete", "complete")):
        row = db.get_item(iid)
        assert row["status"] == status
        assert row["errorClass"] is None

    db.close()


def test_reclaim_honours_before_cutoff(tmp_path):
    """`before` spares rows a live hub is still working on right now."""
    db = _seed(tmp_path)

    reclaimed = db.reclaim_stale_inflight(before=CUTOFF)
    # every seeded row predates the cutoff, so the same set lands
    assert set(reclaimed) == {"item-downloading", "item-connecting", "item-resuming"}

    db = _seed(tmp_path / "fresh")
    assert db.create_item({
        "itemId": "item-live",
        "jobId": "job-mix",
        "url": "https://example.invalid/live.mp4",
        "lane": "server-safe",
        "status": "downloading",
        "created_at": "2026-09-01T00:00:00Z",
        "updated_at": "2026-09-01T00:00:00Z",
    })
    assert set(db.reclaim_stale_inflight(before=CUTOFF)) == {
        "item-downloading", "item-connecting", "item-resuming"}
    assert db.get_item("item-live")["status"] == "downloading"
    db.close()


def test_reclaim_on_clean_db_is_a_noop(tmp_path):
    db = _seed(tmp_path)
    db.update_item("item-downloading", status="complete")
    db.update_item("item-connecting", status="complete")
    db.update_item("item-resuming", status="failed", errorClass="blocked-cors")

    assert db.reclaim_stale_inflight() == []
    db.close()
