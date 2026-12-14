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


def test_guess_extension_returns_empty_for_a_signed_token_url():
    """The shape that produced the extensionless files: a signed CDN link with
    no suffix anywhere in the path."""
    from hub.disk import guess_extension

    url = ("https://cdn.gff.network/p/bFuoWFgjSqtPozKYQ77d_W-SnQa8LsQA5Gy3"
           "ESzmP17jYcaPyON1pyoIrwCWpII33DXi6ELYaaL6lmNKJsDXU9saWyDqO_QPl")
    assert guess_extension(url) == ""


def test_sniff_container_names_only_containers_it_can_prove(tmp_path):
    from hub.disk import sniff_container

    cases = {
        ".mp4": b"\x00\x00\x00 ftypisom",
        ".mkv": b"\x1a\x45\xdf\xa3\x01\x00\x00\x00",
        ".m3u8": b"#EXTM3U\n#EXT-X-VERSION:3\n",
        ".jpg": b"\xff\xd8\xff\xe0\x00\x10JFIF",
        ".png": b"\x89PNG\r\n\x1a\n",
        "": b"who knows what this is",
    }
    for want, head in cases.items():
        path = tmp_path / f"probe{want or '.bin'}"
        path.write_bytes(head + b"\x00" * 32)
        assert sniff_container(path) == want, head


def test_rename_part_gives_an_extensionless_file_the_container_it_proves(tmp_path):
    """The field result of a suffix-less URL was a file named
    "Andrewxtyler Suck Eachother Tyxxxdrew 89 playlists-61" with no extension:
    right bytes, and Windows opens none of them. Only an extensionless final
    name is sniffed, so nothing that already carries one is touched."""
    from hub.disk import DiskManager

    disk = DiskManager(tmp_path)
    part = disk.part_path("clip", None)
    part.write_bytes(b"\x00\x00\x00 ftypisom" + b"\x00" * 100)
    final = disk.rename_part("clip", 0)
    assert final.name == "clip.mp4"

    part2 = disk.part_path("named.mp4", None)
    part2.write_bytes(b"\x00\x00\x00 ftypisom" + b"\x00" * 100)
    assert disk.rename_part("named.mp4", 0).name == "named.mp4"

    part3 = disk.part_path("unknown", None)
    part3.write_bytes(b"who knows what this is")
    assert disk.rename_part("unknown", 0).name == "unknown"


def test_rename_part_does_not_clobber_a_taken_name_after_sniffing(tmp_path):
    from hub.disk import DiskManager

    disk = DiskManager(tmp_path)
    (tmp_path / "clip.mp4").write_bytes(b"already here")
    part = disk.part_path("clip", None)
    part.write_bytes(b"\x00\x00\x00 ftypisom" + b"\x00" * 100)
    final = disk.rename_part("clip", 0)
    assert final.name == "clip (2).mp4"
