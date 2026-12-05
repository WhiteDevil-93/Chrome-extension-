"""Startup .part sweep semantics (rulings 1-2 lifecycle side): crashed-run
wreckage deleted, claimed stems untouched, failed-item parts kept for exactly
one restart window, cancel prunes its part immediately."""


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


def test_sweep_keeps_nested_ytdlp_partials_of_live_items(tmp_path):
    """M-15: yt-dlp's own partials nest (.part.part, .part-FragN.part) and
    their stems never equal a finalName, so the stem comparison never described
    them. A mid-flight sweep must not eat an in-flight item's nested work;
    leftovers of finished items are unclaimed and stay swept."""
    disk = DiskManager(tmp_path / "root")
    live_part = disk.part_path("clip.mp4", None)
    live_part.write_bytes(b"head")
    nested = disk.root / "clip.mp4.part.part"
    nested.write_bytes(b"frag head")
    frag = disk.root / "clip.mp4.part.part-Frag1.part"
    frag.write_bytes(b"frag")
    orphan = disk.part_path("other.mp4", None)
    orphan.write_bytes(b"wreckage")

    res = disk.sweep_orphan_parts({"clip.mp4"})
    assert set(res["deleted"]) == {str(orphan)}
    assert live_part.exists()
    assert nested.exists()
    assert frag.exists()
