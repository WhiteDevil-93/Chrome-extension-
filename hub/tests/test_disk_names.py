"""Filename and chunk-boundary regressions exercised by the disk mutation gate."""

from hub.disk import sanitize_filename


def test_sanitize_filename_removes_parent_traversal_markers():
    assert sanitize_filename("a..b") == "a_b"
    assert ".." not in sanitize_filename("a....b")


def test_sanitize_filename_removes_path_separators():
    cleaned = sanitize_filename("../folder\\name.mp4")
    assert "/" not in cleaned
    assert "\\" not in cleaned


def test_sanitize_filename_keeps_unicode_and_uses_fallback():
    assert sanitize_filename("Café (1080p).mp4") == "Café (1080p).mp4"
    assert sanitize_filename("***", fallback="untitled") == "untitled"
