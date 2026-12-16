"""RT-FINDDEEP: "is not in this hub" was only true of the newest 250 rows.

RT-FINDID taught the id-taking verbs to read a paste as an id, and its message kept the
honest denominator: `(250 rows searched, newest first)`, because — in the resolver's own
docstring — "not in this hub" is only true of what was read. Measured live 2026-12-16 on
hub c90c36647563, that denominator made the sentence a lie about most of the corpus:

    $ hub attempts 8f9c3b5c
    attempts: 8f9c3b5c is not in this hub (250 rows searched, newest first - try `hub tail`)

The row exists and carries four recorded tries (`advanced`, `hub-offline/yt-dlp-exit-1`
x4), but the table held **895 rows**, so **645 rows (72 %)** sat outside the claim. A
denominator printed next to a denial is only a defence if the operator knows what the
bound means; the cheaper fix is to stop denying until the read has actually covered the
table.

Shape: when the first scan comes back FULL and finds nothing, read once more at
`FIND_DEEP_SCAN` (= `TAIL_SCAN_LIMIT`, 2000) before declaring absence. Cost is one extra
lean `/api/jobs`, paid only on a fragment miss — an exact id never reaches the resolver,
a fresh fragment resolves in the first scan, and a small corpus whose first scan was not
full has nothing unread to widen over (that condition is asserted, not assumed). When the
deep scan itself hits its bound, the sentence changes dialect to say it searched the
newest N and the row may predate them.

Control rule: the control arm is a fragment that resolves in the shallow scan and must
therefore make exactly ONE `/api/jobs` request — it is what proves the widening is bought
by the miss and not paid by every call.
"""

import pytest

from hub import cli


@pytest.fixture
def stub(monkeypatch):
    """Install a path-keyed `cli.get` and hand back the paths it was asked for."""
    def install(routes):
        calls = []

        def fake_get(base, token, path, **kw):
            calls.append(path)
            return routes.get(path, (404, {}))

        monkeypatch.setattr(cli, "get", fake_get)
        return calls
    return install


def _ids(count, start=0):
    return [{"itemId": f"item-fill{i:05d}"} for i in range(start, start + count)]


SHALLOW = f"/api/jobs?limit={cli.FIND_SCAN}"
DEEP = f"/api/jobs?limit={cli.FIND_DEEP_SCAN}"


# ---------------------------------------------------------------- control


def test_control_a_fragment_that_resolves_shallow_never_widens(stub):
    """One request when the first scan is enough — the widening is miss-only."""
    rows = _ids(120) + [{"itemId": "item-target01"}]
    calls = stub({SHALLOW: (200, rows)})
    assert cli.find_item("http://127.0.0.1:1", "tok", "target01") == (
        "found", "item-target01")
    assert calls == [SHALLOW], calls


# ------------------------------------------------------------- the widening


def test_a_full_shallow_scan_that_missed_reads_deeper_before_denying(stub):
    """The live defect: the row is older than the shallow window, not absent."""
    deep = _ids(cli.FIND_SCAN) + _ids(cli.FIND_DEEP_SCAN - cli.FIND_SCAN - 1,
                                       start=cli.FIND_SCAN) + [{"itemId": "item-oldrow"}]
    calls = stub({
        SHALLOW: (200, _ids(cli.FIND_SCAN)),          # full, and no match
        DEEP: (200, deep),
    })
    assert cli.find_item("http://127.0.0.1:1", "tok", "oldrow") == (
        "found", "item-oldrow")
    assert calls == [SHALLOW, DEEP], calls


def test_a_small_corpus_does_not_pay_for_a_second_read(stub):
    """A short first scan IS the whole table, so widening would re-read nothing."""
    calls = stub({SHALLOW: (200, _ids(40))})
    assert cli.find_item("http://127.0.0.1:1", "tok", "nosuch") == ("not-found", 40)
    assert calls == [SHALLOW], calls
    assert cli._searched_words(40) == (
        "40 rows searched, newest first - try `hub tail`")


def test_a_miss_past_the_deep_bound_says_the_row_may_predate_it(stub):
    """At the bound the sentence changes dialect: newest-N, not the whole table."""
    calls = stub({
        SHALLOW: (200, _ids(cli.FIND_SCAN)),
        DEEP: (200, _ids(cli.FIND_DEEP_SCAN)),
    })
    assert cli.find_item("http://127.0.0.1:1", "tok", "ancient") == (
        "not-found", cli.FIND_DEEP_SCAN)
    assert calls == [SHALLOW, DEEP], calls
    words = cli._searched_words(cli.FIND_DEEP_SCAN)
    assert words.startswith(f"the newest {cli.FIND_DEEP_SCAN} rows searched"), words
    assert "may predate them" in words, words


def test_an_ambiguous_fragment_needs_no_second_read(stub):
    """Two candidates in the newest rows cannot become one by reading more of them."""
    rows = _ids(300 - 2) + [{"itemId": "item-col01"}, {"itemId": "item-col02"}]
    calls = stub({SHALLOW: (200, rows)})
    kind, payload = cli.find_item("http://127.0.0.1:1", "tok", "col0")
    assert kind == "ambiguous" and len(payload) == 2, (kind, payload)
    assert calls == [SHALLOW], calls


def test_an_unreadable_scan_still_answers_not_found_without_a_second_try(stub):
    """A hub that will not answer the scan is not a row that is missing."""
    calls = stub({})                       # every path 404s
    assert cli.find_item("http://127.0.0.1:1", "tok", "anything") == ("not-found", 0)
    assert calls == [SHALLOW], calls


# ------------------------------------------------------------ the verb line


def test_the_verb_line_keeps_the_count_it_actually_read(tmp_hub, pair_token):
    """Regression for the wording: a small hub still says what it searched."""
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-fd", "items": [{"itemId": "item-fd-one",
                                      "url": "https://cdn.test/fd.mp4"}]})
    assert response.status_code == 200, response.text
    lines = []
    code = cli.verb_attempts(f"http://127.0.0.1:{tmp_hub.port}",
                             tmp_hub.config["token"], lines.append, "qqzz")
    assert code == cli.EXIT_BAD_ARGS, lines
    text = " ".join(lines)
    assert "is not in this hub" in text, text
    assert "rows searched, newest first" in text, text
