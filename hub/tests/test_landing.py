"""RT-TINYCOMPLETE: `complete` meant the transfer finished, never that a file
useful to a media library landed.

Measured over the live library on 2026-12-16: 505 rows answer `complete`, all 505
are present on disk, and DB `bytesDone` equals the bytes on disk for every one of
them — so the size the hub prints is true. The type of what landed was never
asked. Sniffing the same 16 bytes `sniff_container` already reads at rename time
answers it: 387 real containers, **55 HLS manifests** (the playlist text arrived
and the segments never merged — 10.9 % of everything the hub calls finished), 19
images, 1 file at exactly 0 bytes (`Gay Gooning 576895548.php`), 43 with no
signature the hub ever delivers. And of the 387 bodies inside a real container,
19 (4.9 %) are under 100 KB against a 7.9 MB median — headers of pulls that
stopped almost immediately.

No surface said any of this: the tail printed a byte count and the console
printed a green pill. The marker is deliberately read-side and advisory — a
35-byte GIF is a legitimately complete 35-byte GIF, so moving these rows to
`failed` would be the opposite lie and would hand the retry sweep 137 rows the
operator never asked about. `status` never changes; one word says what landed.
"""

from __future__ import annotations

import pytest

from hub import cli
from hub.cli import _landing_mark, _landing_note
from hub.disk import (LANDING_EMPTY, LANDING_IMAGE, LANDING_MANIFEST,
                      LANDING_MEDIA, LANDING_PAGE, LANDING_STUB, LANDING_UNKNOWN,
                      STUB_BYTES, SUSPECT_LANDINGS, landing_kind)

MP4_HEAD = b"\x00\x00\x00\x20ftypisom"
MANIFEST = b"#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nseg-0.ts\n"
GIF = b"GIF89a\x80\x02\x80\x02"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
TEXT = b"<!DOCTYPE html><html><head>Nothing here</head>"
# The measured no-signature body: 28 of the live `unknown` rows are 4,096 literal
# X's written against host 127.0.0.1 (gauntlet fixtures like `gaunt-trav-…-i.mp4`
# and `CON_`), which is what "the hub cannot read this" actually looks like.
JUNK = b"XXXXXXXX" * 4
# The exact first 16 bytes of item-1797239581856 (479,972 B, justthegays.tv).
PAGE = b"<!doctype html>\n<html la"


def _body(kind: str, size: int | None = None) -> bytes:
    head = {
        "mp4": MP4_HEAD, "manifest": MANIFEST, "gif": GIF, "png": PNG,
        "text": TEXT, "page": PAGE, "junk": JUNK, "empty": b"",
    }[kind]
    if size is None:
        return head + b"\x00" * (STUB_BYTES - len(head))
    return (head + b"\x00" * size)[:max(size, len(head))]


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    return item_id


def _finish(tmp_hub, item_id, body: bytes, *, name=None, subdir=None,
            part=True, status="complete"):
    """Land a body on disk and stamp the row the way a finished download would."""
    name = name or f"{item_id}.mp4"
    path = tmp_hub.disk.root / (f"{subdir}/{name}" if subdir else name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(body)
    tmp_hub.db.update_item(item_id, status=status, finalName=name,
                           partPath=str(path.parent / (path.name + ".part"))
                           if part else "")
    return path


# --------------------------------------------------------------- the kinds

def test_a_real_container_of_plausible_size_is_not_flagged(tmp_hub):
    """Positive control: everything below is measured against this row.

    If the control itself came back suspect, the marker would be a complaint
    about the library rather than about the tail of it.
    """
    item_id = _enqueue(tmp_hub, "item-land-media")
    path = _finish(tmp_hub, item_id, _body("mp4"))
    assert landing_kind(path) == LANDING_MEDIA


def test_a_manifest_lands_as_a_manifest_not_a_video(tmp_hub):
    item_id = _enqueue(tmp_hub, "item-land-manifest")
    path = _finish(tmp_hub, item_id, _body("manifest"))
    assert landing_kind(path) == LANDING_MANIFEST


def test_an_image_lands_as_an_image(tmp_hub):
    item_id = _enqueue(tmp_hub, "item-land-gif")
    path = _finish(tmp_hub, item_id, _body("gif"))
    assert landing_kind(path) == LANDING_IMAGE


def test_a_png_is_an_image_too(tmp_hub):
    """Both live image cases: 13 `.gif` and 5 `.png` among the 483 complete rows."""
    item_id = _enqueue(tmp_hub, "item-land-png")
    path = _finish(tmp_hub, item_id, _body("png"))
    assert landing_kind(path) == LANDING_IMAGE


def test_zero_bytes_is_its_own_answer(tmp_hub):
    """`Gay Gooning 576895548.php` is 0 bytes, and no sniff can say anything."""
    item_id = _enqueue(tmp_hub, "item-land-empty")
    path = _finish(tmp_hub, item_id, b"")
    assert landing_kind(path) == LANDING_EMPTY


def test_bytes_with_no_signature_the_hub_delivers_are_unknown(tmp_hub):
    """RT-SNIFFPAGE moved this arm's body: HTML is a named thing now, so the
    claim about unrecognised bytes is carried by the shape that is genuinely
    unrecognised — 4,096 literal X's, the measured shape of 28 live `unknown`
    rows written against 127.0.0.1."""
    item_id = _enqueue(tmp_hub, "item-land-unknown")
    path = _finish(tmp_hub, item_id, _body("junk"))
    assert landing_kind(path) == LANDING_UNKNOWN


def test_a_webpage_is_typed_as_a_page_not_as_unrecognised_bytes(tmp_hub):
    """Six live rows are a webpage in a media library, and `unknown` was the
    same word the hub uses for "I could not read this"."""
    item_id = _enqueue(tmp_hub, "item-land-page")
    path = _finish(tmp_hub, item_id, _body("page"))
    assert landing_kind(path) == LANDING_PAGE


def test_a_page_is_a_page_at_both_measured_sizes(tmp_hub):
    """The threshold is about bytes that stopped early, not about pages: the
    smallest live page body is 25,724 B and the largest 1,532,386 B, and both
    are the same failure."""
    small = _finish(tmp_hub, _enqueue(tmp_hub, "item-land-page-small"),
                    _body("page", 25724))
    big = _finish(tmp_hub, _enqueue(tmp_hub, "item-land-page-big"),
                  _body("page", 1_532_386))
    assert landing_kind(small) == LANDING_PAGE
    assert landing_kind(big) == LANDING_PAGE


def test_a_page_is_suspect_and_media_is_not(tmp_hub):
    """`hub suspect` tallies from SUSPECT_LANDINGS, so the new word has to be in
    the set or the six rows stay invisible in the tally it exists to produce."""
    assert LANDING_PAGE in SUSPECT_LANDINGS
    assert LANDING_MEDIA not in SUSPECT_LANDINGS


def test_the_page_word_prints_as_webpage():
    from hub.cli import _landing_mark
    assert _landing_mark({"landing": LANDING_PAGE}) == " ~webpage"


def test_a_file_that_is_not_there_makes_no_claim(tmp_hub):
    """Silence, not a verdict: the hub must not call an unresolvable row suspect."""
    item_id = _enqueue(tmp_hub, "item-land-gone")
    tmp_hub.db.update_item(item_id, status="complete", finalName="never-landed.mp4",
                           partPath="")
    assert tmp_hub.disk.landing_for(tmp_hub.db.get_item(item_id)) == ""


# ------------------------------------------------------- the stub threshold

def test_a_container_under_the_threshold_is_a_stub(tmp_hub):
    """The 19 live bodies under 100 KB inside a real container, of 387 total."""
    item_id = _enqueue(tmp_hub, "item-land-stub")
    path = _finish(tmp_hub, item_id, _body("mp4", 4096))
    assert path.stat().st_size == 4096
    assert landing_kind(path) == LANDING_STUB


def test_the_threshold_is_inclusive_at_the_boundary(tmp_hub):
    item_id = _enqueue(tmp_hub, "item-land-boundary")
    path = _finish(tmp_hub, item_id, _body("mp4", STUB_BYTES))
    assert path.stat().st_size == STUB_BYTES
    assert landing_kind(path) == LANDING_MEDIA


def test_one_byte_under_the_threshold_is_still_a_stub(tmp_hub):
    item_id = _enqueue(tmp_hub, "item-land-under")
    path = _finish(tmp_hub, item_id, _body("mp4", STUB_BYTES - 1))
    assert path.stat().st_size == STUB_BYTES - 1
    assert landing_kind(path) == LANDING_STUB


def test_size_alone_never_calls_a_gif_a_stub(tmp_hub):
    """The type-aware half: 35 bytes is a stub inside an MP4 and a whole GIF."""
    item_id = _enqueue(tmp_hub, "item-land-tinygif")
    path = _finish(tmp_hub, item_id, GIF[:35].ljust(35, b"\x00"))
    assert path.stat().st_size == 35
    assert landing_kind(path) == LANDING_IMAGE


# ------------------------------------------------------------ resolution

def test_the_body_is_found_in_the_subdirectory_the_row_lives_in(tmp_hub):
    """Tor pulls land in `root/Tor`, so root alone would miss every one of them."""
    item_id = _enqueue(tmp_hub, "item-land-tor")
    _finish(tmp_hub, item_id, _body("manifest"), subdir="Tor")
    assert tmp_hub.disk.landing_for(tmp_hub.db.get_item(item_id)) == LANDING_MANIFEST


def test_a_row_with_no_partpath_falls_back_to_the_library_root(tmp_hub):
    """3 of the live 483 complete rows carry no partPath; all 3 are at the root."""
    item_id = _enqueue(tmp_hub, "item-land-nopart")
    _finish(tmp_hub, item_id, _body("gif"), part=False)
    assert tmp_hub.disk.landing_for(tmp_hub.db.get_item(item_id)) == LANDING_IMAGE


def test_a_row_with_no_name_makes_no_claim(tmp_hub):
    item_id = _enqueue(tmp_hub, "item-land-noname")
    tmp_hub.db.update_item(item_id, status="complete", finalName=None, partPath="")
    assert tmp_hub.disk.landing_for(tmp_hub.db.get_item(item_id)) == ""


def test_a_disk_with_no_such_root_is_silence_not_an_error(tmp_path):
    """`landing_kind` reads through OSError: an unreadable path is no claim."""
    assert landing_kind(tmp_path / "not-here.mp4") == ""


# ---------------------------------------------------------------- the API

def _row(tmp_hub, item_id):
    return next(r for r in tmp_hub.client.get("/api/jobs").json()
                if r["itemId"] == item_id)


def test_the_route_answers_landing_and_leaves_the_verdict_alone(tmp_hub, pair_token):
    item_id = _enqueue(tmp_hub, "item-land-api-manifest")
    _finish(tmp_hub, item_id, _body("manifest"))
    row = _row(tmp_hub, item_id)
    assert row["landing"] == LANDING_MANIFEST
    # The whole point of the marker being read-side: nothing here is a failure.
    assert row["status"] == "complete"


def test_media_answers_media_rather_than_nothing(tmp_hub, pair_token):
    item_id = _enqueue(tmp_hub, "item-land-api-media")
    _finish(tmp_hub, item_id, _body("mp4"))
    assert _row(tmp_hub, item_id)["landing"] == LANDING_MEDIA


def test_a_row_that_is_not_complete_pays_no_disk_read(tmp_hub, pair_token):
    """The gate is status, so a downloading row's half-written body is not typed."""
    item_id = _enqueue(tmp_hub, "item-land-api-queued")
    _finish(tmp_hub, item_id, _body("manifest"), status="downloading")
    row = _row(tmp_hub, item_id)
    assert row["landing"] == ""
    assert row["status"] == "downloading"


def test_a_complete_row_with_no_body_answers_empty_string(tmp_hub, pair_token):
    """Present-and-empty is different from absent: `empty` types the 0-byte case,
    and "" is reserved for a body the hub cannot resolve."""
    item_id = _enqueue(tmp_hub, "item-land-api-missing")
    tmp_hub.db.update_item(item_id, status="complete", finalName="gone.mp4",
                           partPath="")
    assert _row(tmp_hub, item_id)["landing"] == ""


# ---------------------------------------------------------------- the CLI

def _tail(tmp_hub, *argv):
    out = []
    code = cli.run(["tail", *argv], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    return code, [str(line) for line in out]


def test_the_tail_marks_the_body_that_is_not_media(tmp_hub, pair_token):
    item_id = _enqueue(tmp_hub, "item-land-cli-manifest")
    _finish(tmp_hub, item_id, _body("manifest"))
    code, lines = _tail(tmp_hub, "5")
    assert code == 0
    line = next(line for line in lines if item_id in line)
    assert line.endswith(" ~manifest"), line
    footer = [line for line in lines if "not media" in line]
    assert len(footer) == 1, lines
    assert "1 manifest" in footer[0]


def test_the_tail_says_nothing_about_a_row_that_delivered(tmp_hub, pair_token):
    item_id = _enqueue(tmp_hub, "item-land-cli-media")
    _finish(tmp_hub, item_id, _body("mp4"))
    code, lines = _tail(tmp_hub, "5")
    assert code == 0
    line = next(line for line in lines if item_id in line)
    assert " ~" not in line, line
    assert not [line for line in lines if "not media" in line]


def test_the_footer_tallies_by_kind(tmp_hub, pair_token):
    """Two kinds on the page must read as two counts, not one repeated word."""
    _finish(tmp_hub, _enqueue(tmp_hub, "item-land-cli-a"), _body("manifest"))
    _finish(tmp_hub, _enqueue(tmp_hub, "item-land-cli-b"), _body("gif"))
    _finish(tmp_hub, _enqueue(tmp_hub, "item-land-cli-c"), _body("mp4"))
    code, lines = _tail(tmp_hub, "5")
    footer = next(line for line in lines if "not media" in line)
    assert "2 row(s) not media" in footer, footer
    assert "1 gif" not in footer  # the word is the marker's, not the extension
    assert "1 image" in footer and "1 manifest" in footer


# ------------------------------------------------------------ the helpers

def test_the_mark_helper_only_speaks_for_suspect_kinds():
    assert _landing_mark({"landing": LANDING_MEDIA}) == ""
    assert _landing_mark({"landing": ""}) == ""
    assert _landing_mark({}) == ""
    assert _landing_mark({"landing": LANDING_EMPTY}) == " ~empty"
    assert _landing_mark({"landing": LANDING_UNKNOWN}) == " ~no-signature"
    assert _landing_mark({"landing": "something-new"}) == ""


def test_the_note_helper_says_nothing_over_a_clean_page():
    assert _landing_note([]) == ""
    note = _landing_note(["manifest"])
    assert note.startswith("~1 row(s) not media"), note
    assert "the status still says the transfer finished" in note
