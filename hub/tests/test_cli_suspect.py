"""RT-TINYSUSPECT: `hub suspect [N]` — the table-wide answer to "how much of my
library is junk?", which `hub tail` could only answer one page at a time.

RT-TINYCOMPLETE made the hub type a finished body, but it put the word on the
tail line, so the census (measured 2026-12-16: **137 of 507 complete rows** — 55
HLS manifests, 43 with no signature this hub delivers, 19 images, 19 container
stubs, 1 file at 0 bytes) was only readable by paging 507 lines and counting
tildes by hand. This verb asks one question of one endpoint (`/api/jobs?status=complete`)
and answers it in two lines plus a newest-first list.

Two dialects are named, not assumed: an old hub ignores `?status=` and answers
the unfiltered table, and an older one answers rows with no `landing` key at all.
The second is "this corpus was never typed", not "nothing is suspect", and it
must not come back as a clean bill.
"""

from __future__ import annotations

import pytest

from hub import cli
from hub.disk import LANDING_MANIFEST

MP4_HEAD = b"\x00\x00\x00\x20ftypisom"
MANIFEST = b"#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nseg-0.ts\n"
GIF = b"GIF89a\x80\x02\x80\x02"


def _enqueue(tmp_hub, item_id, host="cdn.test"):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://{host}/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    return item_id


def _finish(tmp_hub, item_id, body: bytes):
    name = f"{item_id}.mp4"
    path = tmp_hub.disk.root / name
    path.write_bytes(body)
    tmp_hub.db.update_item(item_id, status="complete", finalName=name,
                           partPath=str(path.parent / (name + ".part")),
                           bytesDone=len(body))
    return path


def _suspect(tmp_hub, *argv):
    out = []
    code = cli.run(["suspect", *argv], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    return code, [str(line) for line in out]


def _rows(lines):
    return [line for line in lines if line.startswith("item-")]


def _census(lines):
    return [line for line in lines if line.startswith("suspect:")]


# --------------------------------------------------------------------- green

def test_a_library_of_real_media_has_nothing_suspect(tmp_hub, pair_token):
    """Positive control: the verb must be able to say "nothing" and be believed.

    Without this arm, "0 suspects" is indistinguishable from a verb that reads
    the wrong field on every row.
    """
    _finish(tmp_hub, _enqueue(tmp_hub, "item-susp-media"),
            MP4_HEAD + b"\x00" * (120 * 1024))
    code, lines = _suspect(tmp_hub)
    assert code == cli.EXIT_OK, lines
    assert not _rows(lines), lines
    assert any("none of 1 complete rows" in line for line in _census(lines)), lines


def test_a_manifest_row_is_named_and_counted(tmp_hub, pair_token):
    item_id = _enqueue(tmp_hub, "item-susp-manifest")
    _finish(tmp_hub, item_id, MANIFEST)
    code, lines = _suspect(tmp_hub)
    assert code == cli.EXIT_OK, lines
    assert len(_rows(lines)) == 1, lines
    assert _rows(lines)[0].startswith(item_id), lines
    assert LANDING_MANIFEST in _rows(lines)[0], lines
    assert any("1 of 1 complete rows" in line for line in _census(lines)), lines


def test_the_census_tallies_by_kind_not_by_row(tmp_hub, pair_token):
    """Three rows, two kinds: the footer is a census, not a repeated word."""
    _finish(tmp_hub, _enqueue(tmp_hub, "item-susp-a"), MANIFEST)
    _finish(tmp_hub, _enqueue(tmp_hub, "item-susp-b"), GIF)
    _finish(tmp_hub, _enqueue(tmp_hub, "item-susp-c"), MP4_HEAD + b"\x00" * 200000)
    code, lines = _suspect(tmp_hub)
    assert code == cli.EXIT_OK, lines
    assert len(_rows(lines)) == 2, lines      # the real MP4 is not listed
    census = next(line for line in _census(lines) if "of 3 complete rows" in line)
    assert "2 of 3 complete rows" in census, census
    assert "1 image" in census and "1 manifest" in census, census


def test_the_page_is_capped_and_the_cap_is_admitted(tmp_hub, pair_token):
    """`hub suspect 2` prints two lines and says there were three to print."""
    for one in ("item-susp-x", "item-susp-y", "item-susp-z"):
        _finish(tmp_hub, _enqueue(tmp_hub, one), MANIFEST)
    code, lines = _suspect(tmp_hub, "2")
    assert code == cli.EXIT_OK, lines
    assert len(_rows(lines)) == 2, lines
    assert any("newest 2 of 3" in line for line in lines), lines
    # The census is table-wide, so the cap must not shrink the count it states.
    assert any("3 of 3 complete rows" in line for line in _census(lines)), lines


def test_a_hub_with_no_complete_rows_says_so(tmp_hub, pair_token):
    _enqueue(tmp_hub, "item-susp-queued")
    code, lines = _suspect(tmp_hub)
    assert code == cli.EXIT_OK, lines
    assert any("no complete rows" in line for line in _census(lines)), lines


def test_a_word_that_is_not_a_number_is_refused_before_the_ask(tmp_hub, pair_token):
    """A silent fallback is how a flag lies, so the parse is strict and cheap."""
    def boom(*args, **kwargs):
        raise AssertionError("a bad argument must not spend a request")

    monkey = pytest.MonkeyPatch()
    monkey.setattr(cli, "get", boom)
    try:
        code, lines = _suspect(tmp_hub, "lots")
    finally:
        monkey.undo()
    assert code == cli.EXIT_BAD_ARGS, lines
    assert any("is not a number" in line for line in lines), lines


# ----------------------------------------------------------------- dialects

def _fake_get(monkeypatch, code, payload):
    seen = {}

    def fake_get(base, token, path, **kwargs):
        seen["path"] = path
        return code, payload

    monkeypatch.setattr(cli, "get", fake_get)
    return seen


def test_a_hub_that_never_typed_the_body_says_so_rather_than_passing_clean(
        tmp_hub, monkeypatch):
    """An old hub answers rows without `landing`; that is silence, not a verdict."""
    seen = _fake_get(monkeypatch, 200, [
        {"itemId": "item-old-1", "status": "complete", "finalName": "a.mp4"},
        {"itemId": "item-old-2", "status": "complete", "finalName": "b.mp4"}])
    out = []
    code = cli.run(["suspect"], base="http://127.0.0.1:1", token="t", out=out.append)
    lines = [str(line) for line in out]
    assert code == cli.EXIT_OK, lines
    assert any("types none of them" in line for line in lines), lines
    # The clean bill is the wrong answer here, and it must not also be printed.
    assert not any(line.startswith("suspect: none of") for line in lines), lines
    assert "status=complete" in seen["path"], seen


def test_an_unfiltered_reply_is_named_as_an_ignored_filter(tmp_hub, monkeypatch):
    """RT-TAILSTATUS's rule re-used: an unknown query parameter is ignored, not
    refused, so the rows decide whether the filter was honoured."""
    _fake_get(monkeypatch, 200, [
        {"itemId": "item-old-1", "status": "complete", "landing": "manifest"},
        {"itemId": "item-old-2", "status": "failed", "landing": ""}])
    out = []
    code = cli.run(["suspect"], base="http://127.0.0.1:1", token="t", out=out.append)
    lines = [str(line) for line in out]
    assert code == cli.EXIT_OK, lines
    assert any("ignored ?status=" in line for line in lines), lines
    # The failed row must not inflate the denominator of a complete-row census.
    assert any("1 of 1 complete rows" in line for line in lines), lines


def test_no_hub_and_a_refusal_keep_their_exit_codes(tmp_hub, monkeypatch):
    _fake_get(monkeypatch, 0, {})
    out = []
    assert cli.run(["suspect"], base="http://127.0.0.1:1", token="t",
                   out=out.append) == cli.EXIT_NO_HUB
    assert any("hub not listening" in str(line) for line in out), out
    _fake_get(monkeypatch, 403, {})
    out = []
    assert cli.run(["suspect"], base="http://127.0.0.1:1", token="t",
                   out=out.append) == cli.EXIT_NO_TOKEN
    assert any("refused (403)" in str(line) for line in out), out


# ------------------------------------------------------ the hub is not a CDN
#
# RT-SUSPECTHOME. Measured 2026-12-16 over the live table: 28 of the 552 complete
# rows were fetched from 127.0.0.1 — the gauntlet fixtures (`gaunt-trav-…`,
# `gaunt-dup-…`, `CON_`), 4,096 literal X's each — and every one of them typed
# `unknown`. They were the WHOLE `no-signature` class: the other 524 rows had no
# unknown body at all. So the census reported one bucket nobody could act on,
# made entirely of the hub testing itself.

def _selftest(lines):
    return [line for line in lines if line.startswith("self-test")]


def test_the_hub_itself_is_not_counted_as_library_junk(tmp_hub, pair_token):
    """One junk body from the internet, one junk body the hub served to itself:
    the census is about the first, and the second is named on its own line."""
    _finish(tmp_hub, _enqueue(tmp_hub, "item-home-lib"), MANIFEST)
    _finish(tmp_hub, _enqueue(tmp_hub, "item-home-self", host="127.0.0.1"), MANIFEST)

    code, lines = _suspect(tmp_hub)

    assert code == cli.EXIT_OK, lines
    assert any("1 of 1 complete rows" in line for line in _census(lines)), lines
    assert len(_rows(lines)) == 1, lines
    assert "item-home-lib" in _rows(lines)[0], lines
    assert len(_selftest(lines)) == 1, lines
    assert "1 complete row(s) fetched from 127.0.0.1" in _selftest(lines)[0], lines
    assert "(1 of them would have been suspect)" in _selftest(lines)[0], lines


def test_the_split_is_by_host_not_by_kind(tmp_hub, pair_token):
    """A self-test row that landed as real media is still not library content:
    excluding it because it is suspect would make the split a way of flattering
    the count rather than a statement about where the bytes came from."""
    _finish(tmp_hub, _enqueue(tmp_hub, "item-home-gif"), GIF)
    _finish(tmp_hub, _enqueue(tmp_hub, "item-home-good", host="127.0.0.1"),
            MP4_HEAD + b"\x00" * 200000)

    code, lines = _suspect(tmp_hub)

    assert any("1 of 1 complete rows" in line for line in _census(lines)), lines
    line = _selftest(lines)[0]
    assert "not counted above" in line, line
    assert "would have been suspect" not in line, line


def test_a_hub_of_only_self_test_rows_says_so_rather_than_a_clean_bill(
        tmp_hub, pair_token):
    """"none of 0 complete rows" is a clean bill for a library that is not there."""
    _finish(tmp_hub, _enqueue(tmp_hub, "item-home-only", host="127.0.0.1"), MANIFEST)

    code, lines = _suspect(tmp_hub)

    assert code == cli.EXIT_OK, lines
    assert any("no library rows to type" in line for line in _census(lines)), lines
    assert not any("none of 0 complete rows" in line for line in lines), lines
    assert len(_selftest(lines)) == 1, lines


def test_a_library_with_no_self_test_rows_prints_no_self_test_line(
        tmp_hub, pair_token):
    """Control for the three arms above: the extra line is a fact about the rows,
    not a fixture of the verb."""
    _finish(tmp_hub, _enqueue(tmp_hub, "item-home-plain"), MANIFEST)

    code, lines = _suspect(tmp_hub)

    assert not _selftest(lines), lines
    assert any("1 of 1 complete rows" in line for line in _census(lines)), lines


def test_every_loopback_spelling_is_the_hub(tmp_hub, monkeypatch):
    """`localhost`, `[::1]` and `127.0.0.1:18790` are the same origin, and the
    census must not call two of them library content because the socket differs."""
    _fake_get(monkeypatch, 200, [
        {"itemId": "item-home-a", "status": "complete", "landing": "manifest",
         "url": "http://localhost:18790/a.mp4"},
        {"itemId": "item-home-b", "status": "complete", "landing": "manifest",
         "url": "http://[::1]:18790/b.mp4"},
        {"itemId": "item-home-c", "status": "complete", "landing": "manifest",
         "url": "http://127.0.0.1:18790/c.mp4"},
        {"itemId": "item-home-d", "status": "complete", "landing": "manifest",
         "url": "https://cdn.test/d.mp4"}])

    out = []
    code = cli.run(["suspect"], base="http://127.0.0.1:1", token="t", out=out.append)
    lines = [str(line) for line in out]

    assert code == cli.EXIT_OK, lines
    assert any("1 of 1 complete rows" in line for line in lines), lines
    assert any("3 complete row(s) fetched from" in line for line in _selftest(lines)), lines
