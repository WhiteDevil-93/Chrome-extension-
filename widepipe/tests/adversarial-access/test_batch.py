"""Batch parsing, output naming, and summary counting."""

from __future__ import annotations

from widepipe.batch import item_output, parse_batch, summarise

SERVICE = "https://example.test/vl.php?"


def test_parse_batch_skips_comments_and_builds_file_id_urls():
    items, skipped = parse_batch([
        "# a comment",
        "",
        "https://cdn.example.test/manifest.mpd",
        "file_id=abc123&t=token&s=sig",
        "bare-token",
    ], SERVICE)
    assert skipped == []
    assert [item.url for item in items] == [
        "https://cdn.example.test/manifest.mpd",
        "https://example.test/vl.php?file_id=abc123&t=token&s=sig&x=.mpd",
        "https://example.test/vl.php?file_id=bare-token&x=.mpd",
    ]
    assert [item.raw for item in items] == [
        "https://cdn.example.test/manifest.mpd",
        "file_id=abc123&t=token&s=sig",
        "bare-token",
    ]


def test_parse_batch_without_a_service_url_skips_tokens():
    items, skipped = parse_batch(["abc123", "https://cdn.example.test/m.mpd"])
    assert [item.url for item in items] == ["https://cdn.example.test/m.mpd"]
    assert skipped == [("abc123", "not a URL and no batch service URL")]


def test_item_output_is_indexed_beside_the_base():
    from pathlib import Path
    assert Path(item_output("media-out/run.mp4", 2)) == Path("media-out/run-002.mp4")
    assert Path(item_output("out", 1)) == Path("out-001.mp4")


def test_summary_counts_every_line():
    assert summarise(total=4, acquired=2, failed=1, skipped=1) == {
        "total": 4, "acquired": 2, "failed": 1, "skipped": 1}
