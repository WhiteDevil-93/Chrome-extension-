"""RT-DUPES: nothing in this repo asked whether the hub was simply asked twice.

Measured live 2026-12-16 on hub c90c36647563: **936 rows over 873 distinct URLs**, and
the most-pulled URL is
`https://video-nss.xhcdn.com/GPwXQFdvoC8ZHva0iH6IDA==,1797084000/media=hls4/multi=256x144`
with **sixteen `complete` rows** and sixteen different landed names — one 256x144
rendition, sixteen pulls, sixteen files, **27.3 KB total** (about 1.7 KB a pull). The
aggregate is 35 URLs pulled more than once and **63 extra rows**, i.e. 63 exit circuits
and 63 library writes spent on something the library already had. `hub names` audits the
LANDED NAMES (and 405s on this hub); `hub suspect` audits what the bytes ARE; neither
asks the cheaper question, and the repeated 144p rendition is exactly the operator's
"120p image" complaint in queue form.

Shape: one lean `/api/jobs` read grouped on the exact URL string, worst first, with what
each repeat cost in bytes and whether the copies landed as one file rewritten or several
names on disk. No route, no schema, no server change — it answers on the hub that runs.

Control rule: the positive control is a table with no repeats, which must print the
"pulled more than once (0 extra row(s))" header AND the no-repeat sentence on one
request — the duplicate case is only believed because the clean case is shown to cost the
same single read.
"""

import pytest

from hub import cli

SCAN = cli.TAIL_SCAN_LIMIT
PATH = f"/api/jobs?limit={SCAN}"


@pytest.fixture
def stub(monkeypatch):
    def install(routes):
        calls = []

        def fake_get(base, token, path, **kw):
            calls.append(path)
            return routes.get(path, (404, {}))

        monkeypatch.setattr(cli, "get", fake_get)
        return calls
    return install


def _row(item_id, url, status="complete", name=None, bytes_done=1000):
    row = {"itemId": item_id, "url": url, "status": status, "bytesDone": bytes_done}
    if name:
        row["finalName"] = name
    return row


# ---------------------------------------------------------------- control


def test_control_a_clean_table_costs_one_read_and_says_so(stub):
    calls = stub({PATH: (200, [_row("a", "https://x.test/1.mp4"),
                               _row("b", "https://x.test/2.mp4")])})
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    assert calls == [PATH], calls                    # one read, always
    text = "\n".join(out)
    assert "2 row(s) over 2 URL(s)" in text, out
    assert "0 URL(s) pulled more than once (0 extra row(s))" in text, out
    assert "no URL pulled twice" in text, out


# ---------------------------------------------------------------- the counts


def test_repeats_are_counted_and_ordered_worst_first(stub):
    stub({PATH: (200, [
        _row("a1", "https://x.test/twice.mp4", name="twice-1.mp4"),
        _row("a2", "https://x.test/twice.mp4", name="twice-2.mp4"),
        _row("b1", "https://x.test/thrice.mp4", name="t1.mp4"),
        _row("b2", "https://x.test/thrice.mp4", name="t2.mp4"),
        _row("b3", "https://x.test/thrice.mp4", name="t3.mp4"),
        _row("c1", "https://x.test/once.mp4", name="once.mp4"),
    ])})
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    text = "\n".join(out)
    assert "6 row(s) over 3 URL(s) - 2 URL(s) pulled more than once (3 extra row(s))" in text, out
    lines = [line for line in out if line.startswith("   ")]
    assert lines[0].lstrip().startswith("3x"), out      # worst first
    assert "thrice.mp4" in lines[0], lines[0]
    assert "2 names on disk" in lines[1], lines[1]
    assert "twice.mp4" in lines[1], lines[1]


def test_the_verdict_names_what_the_copies_did(stub):
    """Same file rewritten, several names on disk, or nothing landed at all."""
    stub({PATH: (200, [
        _row("r1", "https://x.test/rewrite.mp4", name="same.mp4"),
        _row("r2", "https://x.test/rewrite.mp4", name="same.mp4"),
        _row("f1", "https://x.test/dead.mp4", status="failed", bytes_done=0),
        _row("f2", "https://x.test/dead.mp4", status="failed", bytes_done=0),
        _row("f3", "https://x.test/dead.mp4", status="cancelled", bytes_done=0),
    ])})
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    text = "\n".join(out)
    assert "same file rewritten" in text, out
    assert "no file landed" in text, out
    assert "failedx2, cancelled" in text, out         # status census per group


def test_the_line_cap_is_honoured_and_says_what_it_hid(stub):
    rows = []
    for index in range(3):
        rows.append(_row(f"k{index}a", f"https://x.test/{index}.mp4", name=f"k{index}-a"))
        rows.append(_row(f"k{index}b", f"https://x.test/{index}.mp4", name=f"k{index}-b"))
    stub({PATH: (200, rows)})
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append, limit=1) == cli.EXIT_OK
    text = "\n".join(out)
    assert "3 URL(s) pulled more than once (3 extra row(s))" in text, out
    assert sum(1 for line in out if line.startswith("   ")) == 1, out
    assert "2 more URL(s) pulled more than once" in text, out


# ---------------------------------------------------------------- dialects


def test_a_scan_at_its_bound_says_the_table_is_longer(stub):
    rows = [_row(f"n{i}", f"https://x.test/{i}.mp4") for i in range(SCAN - 2)]
    rows += [_row("d1", "https://x.test/dup.mp4"), _row("d2", "https://x.test/dup.mp4")]
    stub({PATH: (200, rows)})
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    text = "\n".join(out)
    assert f"[the newest {SCAN} rows only - the table is longer]" in text, out[:2]


def test_an_empty_table_is_answered_not_refused(stub):
    stub({PATH: (200, [])})
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    assert "nothing in the table yet" in " ".join(out), out


def test_the_two_refusals_stay_two_different_sentences(monkeypatch):
    """Nothing listening and a hub that refused are different actions."""
    monkeypatch.setattr(cli, "get", lambda base, token, path, **kw: (0, {}))
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_NO_HUB
    assert "hub not listening" in " ".join(out), out

    monkeypatch.setattr(cli, "get",
                        lambda base, token, path, **kw: (403, {"code": "bad-token"}))
    out = []
    assert cli.verb_dupes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_NO_TOKEN
    assert "refused (403)" in " ".join(out), out


# ------------------------------------------------------------- the dispatcher


def test_the_verb_parses_a_number_and_ignores_a_stray_word(tmp_hub, monkeypatch):
    """`hub dupes 3` is a limit; a stray word is ignored, not guessed at."""
    seen = {}

    def fake_get(base, token, path, **kw):
        seen["path"] = path
        rows = []
        for index in range(4):
            rows.append(_row(f"p{index}a", f"https://x.test/{index}.mp4", name=f"p{index}a"))
            rows.append(_row(f"p{index}b", f"https://x.test/{index}.mp4", name=f"p{index}b"))
        return 200, rows

    monkeypatch.setattr(cli, "get", fake_get)
    out = []
    code = cli.run(["dupes", "3", "worst"], base="http://127.0.0.1:1", token="tok",
                   out=out.append)
    assert code == cli.EXIT_OK, out
    assert seen["path"] == PATH, seen
    assert sum(1 for line in out if line.startswith("   ")) == 3, out


def test_the_verb_reads_the_real_route(tmp_hub):
    """Not only stubs: two rows enqueued against the running app group together."""
    tmp_hub.app.state.worker_stop.set()
    for index in range(2):
        response = tmp_hub.client.post("/enqueue", json={
            "jobId": f"job-dupe-{index}",
            "items": [{"itemId": f"dupe-{index}",
                       "url": "https://cdn.test/same.mp4"}]})
        assert response.status_code == 200, response.text
    tmp_hub.client.post("/enqueue", json={
        "jobId": "job-dupe-other",
        "items": [{"itemId": "dupe-other", "url": "https://cdn.test/other.mp4"}]})
    out = []
    code = cli.verb_dupes(f"http://127.0.0.1:{tmp_hub.port}", tmp_hub.config["token"],
                          out.append)
    assert code == cli.EXIT_OK, out
    text = "\n".join(out)
    assert "3 row(s) over 2 URL(s) - 1 URL(s) pulled more than once (1 extra row(s))" in text, out
    assert "same.mp4" in text, out
