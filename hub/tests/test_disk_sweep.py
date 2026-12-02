"""Startup .part sweep semantics (rulings 1-2 lifecycle side): crashed-run
wreckage deleted, claimed stems untouched, failed-item parts kept for exactly
one restart window, cancel prunes its part immediately."""

from pathlib import Path

from hub.disk import DiskManager


def test_sweep_deletes_unclaimed_orphan(tmp_path):
    disk = DiskManager(tmp_path / "root")
    live = disk.part_path("live clip", None)
    live.write_bytes(b"in flight")
    orphan = disk.part_path("crashed clip", None)
    orphan.write_bytes(b"wreckage")
    # wreckage under a downloadRoot subdir is stranded too — the sweep rglobs
    # the whole tree, not just the flat root
    nested_orphan = disk.part_path("nested crash", "library/season 1")
    nested_orphan.write_bytes(b"wreckage")

    res = disk.sweep_orphan_parts({"live clip"})
    assert set(res["deleted"]) == {str(orphan), str(nested_orphan)}
    assert res["retained"] == []
    assert not orphan.exists()
    assert not nested_orphan.exists()
    assert live.exists()


def test_sweep_retains_failed_part_for_one_window(tmp_path):
    """keep_failed_parts=true path: the failed item's part survives exactly
    one restart — the next sweep (retention set now gone) prunes it."""
    disk = DiskManager(tmp_path / "root")
    orphan = disk.part_path("failed clip", None)
    orphan.write_bytes(b"wreckage")

    res = disk.sweep_orphan_parts(set(), retain_names={"failed clip"})
    assert set(res["retained"]) == {str(orphan)}
    assert res["deleted"] == []
    assert orphan.exists()

    res = disk.sweep_orphan_parts(set())
    assert res["deleted"] == [str(orphan)]
    assert not orphan.exists()


def test_cancel_prunes_part_immediately(tmp_path):
    """delete_part is what cancel_item calls — the claimed part dies at once,
    and deleting an absent part is a no-op, not an error."""
    disk = DiskManager(tmp_path / "root")
    part = disk.part_path("canceled clip", "Downloads")
    part.write_bytes(b"partial")
    disk.delete_part("canceled clip", "Downloads")
    assert not part.exists()
    disk.delete_part("canceled clip", "Downloads")
