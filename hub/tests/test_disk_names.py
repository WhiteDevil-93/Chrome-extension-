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


def test_a_fragmented_mp4_that_opens_at_the_payload_is_still_mp4(tmp_path):
    """RT-SNIFFFRAG: the live shape that made real video look like junk.

    Measured 2026-12-16: 9 of the 44 unsniffable `complete` bodies open with a
    `moof` box at offset 4 instead of `ftyp` — Facebook CDN fragments
    (`video-jnb2-1.xx.fbcdn.net/o1/v/t2/f2/m…`, 10,917–216,067 B, bytesDone ==
    bytesTotal on all nine, so the CDN served exactly these bytes). The sniffer
    only knew `ftyp` there, so `landing_kind` called video `unknown` and `hub
    suspect` over-counted by nine rows.
    """
    from hub.disk import FRAGMENT_BOX_TYPES, sniff_container

    # First 16 bytes of item-1c95284e… (216,067 B), quoted from the live file.
    real = b"\x00\x00\x02\xbc" + b"moof" + b"\x00\x00\x00\x10" + b"mfhd"
    path = tmp_path / "fragment.mp4"
    path.write_bytes(real + b"\x00" * 32)
    assert sniff_container(path) == ".mp4"

    for box in sorted(FRAGMENT_BOX_TYPES):
        probe = tmp_path / f"box-{box.decode()}"
        probe.write_bytes(b"\x00\x00\x00\x20" + box + b"\x00" * 8)
        assert sniff_container(probe) == ".mp4", box

    # The class is closed: an unrecognised box is still "no signature at all",
    # which is the answer that keeps a text error page typed as suspect.
    negative = tmp_path / "not-a-box"
    negative.write_bytes(b"\x00\x00\x00\x20junk" + b"\x00" * 8)
    assert sniff_container(negative) == ""


def test_a_webpage_is_named_html_rather_than_left_unrecognised(tmp_path):
    """RT-SNIFFPAGE: the live shape `unknown` was hiding.

    Measured 2026-12-16 over the 519 live `complete` rows: 6 bodies open with an
    HTML doctype — `item-1797239581856` and `item-1797239931711` (justthegays.tv,
    479,972 B each, no extension at all), `ADULT PORN LINKS.onion` 1,532,386 B,
    `Knaben Database.onion` 95,307 B, `Tor Browser` 53,521 B and `sicry-bridge
    selftest` 25,724 B. The sniffer returned "", so rename_part left them
    extensionless, audit_names had no `wouldBecome` for them, and `landing_kind`
    typed a webpage with the same word it uses for unreadable bytes.
    """
    from hub.disk import (PAGE_CONTAINER, PAGE_SIGNATURES, is_page_head,
                          sniff_container)

    quoted = [b"<!doctype html>\n<html la",      # justthegays.tv, item-1797239581856
              b"<!DOCTYPE html>\n<html lan",    # Knaben Database.onion
              b"<!DOCTYPE html>\n<html lang="]  # ADULT PORN LINKS.onion / Tor Browser
    for index, head in enumerate(quoted):
        path = tmp_path / f"page-{index}"
        path.write_bytes(head + b"\x00" * 32)
        assert sniff_container(path) == PAGE_CONTAINER, head
        assert is_page_head(head), head

    # Every member of the class gets its own probe, so the one this corpus has
    # not proven (`<html` at offset 0) cannot be quietly dropped.
    for index, sig in enumerate(PAGE_SIGNATURES):
        path = tmp_path / f"sig-{index}"
        path.write_bytes(sig + b" rest of the document>" + b"\x00" * 32)
        assert sniff_container(path) == PAGE_CONTAINER, sig

    # A byte-order mark or a leading newline is still the same page: the hub
    # called those transfers complete too.
    for junk_before in (b"\xef\xbb\xbf", b"\n", b"  \t\r\n"):
        path = tmp_path / f"bom-{len(junk_before)}"
        path.write_bytes(junk_before + b"<!DOCTYPE html>" + b"\x00" * 32)
        assert sniff_container(path) == PAGE_CONTAINER, junk_before

    # Negative control, quoted from the library: 4,096 literal X's (the shape of
    # 28 live `unknown` rows on host 127.0.0.1) stays unnamed, because naming it
    # would be inventing a container.
    path = tmp_path / "junk"
    path.write_bytes(b"XXXXXXXX" * 8)
    assert sniff_container(path) == ""


def test_rename_part_names_a_landing_webpage_after_its_own_bytes(tmp_path):
    """The rename path is why this is worth a signature at all: a page pulled off
    an extensionless URL used to land with no name Windows can use, and a body
    the sniffer cannot name still stays extensionless."""
    from hub.disk import DiskManager

    disk = DiskManager(tmp_path)
    page = disk.part_path("index-page", None)
    page.write_bytes(b"<!doctype html>\n<html lang=\"en\">" + b"\x00" * 64)
    assert disk.rename_part("index-page", 0).name == "index-page.html"

    junk = disk.part_path("four-x", None)
    junk.write_bytes(b"XXXXXXXX" * 8)
    assert disk.rename_part("four-x", 0).name == "four-x"


def test_a_fragment_is_typed_by_size_like_any_other_container(tmp_path):
    """The marker forgives the missing header, not the missing bytes: the 216 KB
    fragment is media and the 10.9 KB one is still a stub."""
    from hub.disk import LANDING_MEDIA, LANDING_STUB, landing_kind

    head = b"\x00\x00\x02\xbc" + b"moof" + b"\x00\x00\x00\x10" + b"mfhd"
    whole = tmp_path / "whole.mp4"
    whole.write_bytes(head + b"\x00" * 216067)
    short = tmp_path / "short.mp4"
    short.write_bytes(head + b"\x00" * 10917)
    assert landing_kind(whole) == LANDING_MEDIA
    assert landing_kind(short) == LANDING_STUB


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


# --- SMARTNAMING-1/2: junk-title veto and the URL slug as a naming source -----

def test_slug_from_url_reads_a_human_segment_and_refuses_a_machine_token():
    from hub.disk import slug_from_url

    assert slug_from_url(
        "https://imagecdn.clips4sale.com/accounts990/216024/media/8899512/"
        "tight-teen-november-2024-11-05.mp4") == "tight teen november 2024 11 05"
    assert slug_from_url("https://justthegays.tv/p6921/trending-recent") == "trending recent"
    # base64 CDN token: a word over 24 characters is not a title
    assert slug_from_url(
        "https://cdn.gff.network/p/bFuoWCEReHoqMdlUftPAahVExME3odWaN3h-yt2Y2fF1r6o1gwBiD.mp4") == ""
    # a query-ish blob carrying '=' is not a title either
    assert slug_from_url("https://www.xhcdn.com/videos/5/a.mp4?key=deadbeefcafe") == ""
    # xhcdn's manifest template: a codec marker with a dot left in the stem
    assert slug_from_url("https://video-pr.xhcdn.com/key=abc/media=hls4/_TPL_.mp4.m3u8") == ""
    assert slug_from_url("https://video-pr.xhcdn.com/key=abc/media=hls4/1080.mp4.m3u8") == ""
    # a bare numeric id is not a title
    assert slug_from_url("https://cdn.test/media/8899512.mp4") == ""
    # but the clips4sale preview number is — and it is what separates the 67
    # files that all answered to one impostor title
    assert slug_from_url(
        "https://imagecdn.clips4sale.com/accounts99/297961/clips_previews/prev_33768391.mp4") \
        == "prev 33768391"
    assert slug_from_url("https://theporndude.com/") == ""
    assert slug_from_url(None) == ""


def test_junk_hint_is_vetoed_and_the_url_slug_names_the_file(tmp_path):
    """67 rows on disk were named from the <video> element's own fallback text."""
    mgr = DiskManager(tmp_path)
    url = ("https://imagecdn.clips4sale.com/accounts990/216024/media/8899512/"
           "tight-teen-november-2024-11-05.mp4")
    assert mgr.resolve_final_name("Your browser does not support the video tag", url, "item-1") \
        == "tight teen november 2024 11 05.mp4"


def test_retry_item_hint_is_vetoed_and_falls_to_the_item_id(tmp_path):
    """27 rows were named 'retry-item-<uuid>-<ts>' by a re-enqueue with no title,
    on a token URL that has no slug to offer."""
    mgr = DiskManager(tmp_path)
    url = ("https://cdn.gff.network/p/bFuoWCEReHoqMdlUftPAahVExME3odWaN3h-yt2Y2fF1r6o1gwBiD.mp4")
    assert mgr.resolve_final_name("retry-item-f8c3a694-1b2c-4d5e-8f90-abcdef123456-1797014502617",
                                  url, "item-2") == "item-2.mp4"


def test_a_good_hint_still_wins_over_the_slug_and_keeps_collision_semantics(tmp_path):
    mgr = DiskManager(tmp_path)
    url = ("https://imagecdn.clips4sale.com/accounts990/216024/media/8899512/"
           "tight-teen-november-2024-11-05.mp4")
    assert mgr.resolve_final_name("Real Clip Title", url, "item-3") == "Real Clip Title.mp4"
    (tmp_path / "Real Clip Title.mp4").write_text("x")
    assert mgr.resolve_final_name("Real Clip Title", url, "item-4") == "Real Clip Title (2).mp4"


def test_slug_fallback_survives_a_second_item_on_the_same_slug(tmp_path):
    mgr = DiskManager(tmp_path)
    url = ("https://imagecdn.clips4sale.com/accounts990/216024/media/8899512/"
           "trending-recent.mp4")
    first = mgr.resolve_final_name("Your browser does not support the video tag", url, "i-1")
    assert first == "trending recent.mp4"
    (tmp_path / first).write_text("x")
    second = mgr.resolve_final_name(None, url, "i-2")
    assert second == "trending recent (2).mp4"
