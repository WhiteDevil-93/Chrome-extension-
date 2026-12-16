"""Startup .part sweep semantics (rulings 1-2 lifecycle side): crashed-run
wreckage deleted, claimed stems untouched, failed-item parts kept for exactly
one restart window, cancel prunes its part immediately."""


from hub.disk import SEGMENT_DIR_SUFFIX, DiskManager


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


# RT-SEGORPHAN: a segment pull's workspace is a hidden DIRECTORY beside its
# .part, so the sweep above cannot see it and both owners (fetch on error, and
# twelve exits in lane3_widepipe) have to remember to remove it. The live table
# says they do not all: 4 rows in status `expired` still owned their
# `.item-...-segments` directories on 2026-12-16, holding 205 MB of segments for
# minted URLs that are gone. Terminal plus unrecoverable means litter.


def _segment_dir(root, item_id, files=2, size=8):
    directory = root / f".{item_id}{SEGMENT_DIR_SUFFIX}"
    directory.mkdir(parents=True, exist_ok=True)
    for n in range(files):
        (directory / f"video-{n:04d}.m4s").write_bytes(b"x" * size)
    return directory


def test_a_terminal_items_segment_directory_is_swept_and_its_bytes_counted(tmp_path):
    disk = DiskManager(tmp_path / "root")
    gone = _segment_dir(disk.root, "item-dead", files=3, size=8)
    res = disk.sweep_orphan_segment_dirs(set())
    assert res["removed"] == [str(gone)], res
    assert res["bytes"] == 24, res
    assert not gone.exists()


def test_an_in_flight_items_segment_directory_survives(tmp_path):
    """The whole safety property: bytes are only litter once no worker owns them."""
    disk = DiskManager(tmp_path / "root")
    live = _segment_dir(disk.root, "item-live")
    _segment_dir(disk.root, "item-dead")
    res = disk.sweep_orphan_segment_dirs({"item-live"})
    assert res["kept"] == [str(live)], res
    assert [str(gone) for gone in res["removed"]] == [str(disk.root / ".item-dead-segments")], res
    assert live.exists()
    assert not (disk.root / ".item-dead-segments").exists()


def test_the_segment_sweep_reaches_a_download_root_subdir(tmp_path):
    """Tor pulls land under a subdir, and that is where their segments sit too."""
    disk = DiskManager(tmp_path / "root")
    nested = _segment_dir(disk.root / "Tor", "item-nested")
    res = disk.sweep_orphan_segment_dirs(set())
    assert res["removed"] == [str(nested)], res
    assert not nested.exists()


def test_the_segment_sweep_leaves_a_directory_that_is_not_a_workspace(tmp_path):
    """Control: an ordinary library folder is never litter, however deep it goes."""
    disk = DiskManager(tmp_path / "root")
    library = disk.root / "library"
    (library / "inner").mkdir(parents=True)
    clip = library / "inner" / "clip.mp4"
    clip.write_bytes(b"keep me")
    res = disk.sweep_orphan_segment_dirs(set())
    assert res == {"removed": [], "kept": [], "bytes": 0}, res
    assert clip.exists()


def test_a_directory_the_hub_cannot_delete_is_reported_as_kept(tmp_path, monkeypatch):
    """A locked directory must not be counted as reclaimed."""
    disk = DiskManager(tmp_path / "root")
    locked = _segment_dir(disk.root, "item-locked")
    monkeypatch.setattr("shutil.rmtree", lambda *a, **k: None)
    res = disk.sweep_orphan_segment_dirs(set())
    assert res["removed"] == [], res
    assert res["kept"] == [str(locked)], res
    assert res["bytes"] > 0, res
