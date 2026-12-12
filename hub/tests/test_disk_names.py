"""Filename and chunk-boundary regressions exercised by the disk mutation gate."""

import errno

from hub.app import _disk_error_code
from hub.disk import FILENAME_STEM_MAX_UTF16_UNITS, DiskManager, sanitize_filename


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


def test_long_names_fit_the_component_budget_with_part_suffix(tmp_path):
    name = DiskManager(tmp_path).resolve_final_name(
        "a" * 300, "https://cdn.test/clip.mp4", "item-long")
    units = len(name.encode("utf-16-le")) // 2
    assert units + len(".part") <= 240
    assert name.endswith(".mp4")


def test_truncation_does_not_split_a_surrogate_pair():
    cleaned = sanitize_filename("😀" * 150)
    assert len(cleaned.encode("utf-16-le")) // 2 <= FILENAME_STEM_MAX_UTF16_UNITS
    assert not any(0xD800 <= ord(char) <= 0xDFFF for char in cleaned)


def test_filesystem_errors_have_stable_codes_without_paths():
    secret_path = "/private/operator/library/file.mp4"
    assert _disk_error_code(OSError(errno.ENAMETOOLONG, "long", secret_path)) == "name-too-long"
    assert _disk_error_code(OSError(errno.EINVAL, "invalid", secret_path)) == "name-too-long"
    assert _disk_error_code(OSError(errno.EIO, "io", secret_path)) == "disk-error"
    assert secret_path not in _disk_error_code(OSError(errno.ENAMETOOLONG, "long", secret_path))
