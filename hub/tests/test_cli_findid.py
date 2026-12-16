"""RT-FINDID: both id-taking verbs read a paste as an id, and a paste is rarely an id.

`hub attempts` and `hub replay` take one argument and the docs say it is "the first
column of `hub tail`". That column is 41 wide, padded, and every id on this corpus
carries an `item-` prefix nobody types twice. Measured on the live hub 2026-12-16
against the rows HERETIC-2 pulled (item-h2tor001, one recorded try):

    hub attempts item-h2tor001  ->  try 1  06:58:19  server-safe  complete  ...
    hub attempts h2tor001       ->  h2tor001: no try recorded yet (...)
    hub attempts item-h2tor     ->  item-h2tor: no try recorded yet (...)

Same row, three answers, and the two wrong ones are all-clears: the card whose whole
job is "was this ever tried" says no because the argument was not byte-identical.
`hub replay` was slightly worse in the other direction — it answered "is not in this
hub" about a row that is in the hub, which closes the inquiry instead of reopening it.

Shape: resolve only when the exact answer comes back empty (a normal call pays one
round trip, exactly as before), three tiers so a prefix never degrades into a
substring flood, and more than one candidate is a refusal rather than a guess — hex
ids at 657 rows collide. When nothing resolves, the message states how many of the
newest rows were searched, because "not in this hub" is only true of what was read.

Control rule: the exact-id card is proven first, and the regression it protects —
a row that genuinely has no recorded tries — keeps its old answer and exit code.
"""

import calendar

import pytest

from hub import cli

EPOCH = calendar.timegm((2026, 12, 16, 6, 58, 19, 0, 0, 0))


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _enqueue(tmp_hub, item_id):
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text


def _record(tmp_hub, item_id, **fields):
    tmp_hub.db.record_attempt(item_id, attempt=0, lane="server-safe",
                              outcome="complete", finishedAt=EPOCH,
                              ms=5000, **fields)


def _run(tmp_hub, hub_base, *argv):
    lines = []
    code = cli.run(list(argv), base=hub_base, token=tmp_hub.config["token"],
                   out=lines.append)
    return code, [line for line in lines if line]


# ---------------------------------------------------------------- control


def test_control_the_exact_id_prints_the_trail_with_no_resolution(tmp_hub, hub_base):
    """The happy path is unchanged: one row, its try, and no talk of fragments."""
    _enqueue(tmp_hub, "item-find01")
    _record(tmp_hub, "item-find01", proxy="socks5h://127.0.0.1:9055")
    code, lines = _run(tmp_hub, hub_base, "attempts", "item-find01")
    assert code == cli.EXIT_OK, lines
    assert any("try 1" in line and "server-safe" in line for line in lines), lines
    assert not any("fragment" in line for line in lines), lines


def test_control_an_unknown_id_is_404_at_the_item_route(tmp_hub, pair_token):
    """/item distinguishes an absent row; /attempts does not (200, empty). That
    asymmetry is why the two verbs need the same resolver and not the same fix."""
    missing = tmp_hub.client.get("/item?itemId=no-such-row")
    assert missing.status_code == 404, missing.text
    assert missing.json().get("code") == "item-unknown", missing.text
    empty = tmp_hub.client.get("/attempts?itemId=no-such-row")
    assert empty.status_code == 200, empty.text
    assert empty.json()["attempts"] == [], empty.text


# ---------------------------------------------------------------- attempts


def test_a_fragment_without_the_prefix_finds_the_row(tmp_hub, hub_base):
    """`h2tor001` for `item-h2tor001` — the paste nobody quotes in full."""
    _enqueue(tmp_hub, "item-find01")
    _record(tmp_hub, "item-find01")
    code, lines = _run(tmp_hub, hub_base, "attempts", "find01")
    assert code == cli.EXIT_OK, lines
    assert lines[0] == "find01 -> item-find01 (resolved from a fragment)", lines
    assert any("try 1" in line for line in lines), lines


def test_a_prefix_of_the_real_id_finds_the_row(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-find01")
    _enqueue(tmp_hub, "item-other")
    _record(tmp_hub, "item-find01")
    code, lines = _run(tmp_hub, hub_base, "attempts", "item-find")
    assert code == cli.EXIT_OK, lines
    assert lines[0] == "item-find -> item-find01 (resolved from a fragment)", lines
    assert any("try 1" in line for line in lines), lines


def test_an_uppercase_paste_is_the_same_id(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-find01")
    _record(tmp_hub, "item-find01")
    code, lines = _run(tmp_hub, hub_base, "attempts", "FIND01")
    assert code == cli.EXIT_OK, lines
    assert any("try 1" in line for line in lines), lines


def test_two_rows_sharing_a_fragment_are_refused_not_guessed(tmp_hub, hub_base):
    """The hub has hundreds of hex ids; picking one silently is a wrong card."""
    _enqueue(tmp_hub, "item-ab100")
    _enqueue(tmp_hub, "item-ab200")
    _record(tmp_hub, "item-ab100")
    code, lines = _run(tmp_hub, hub_base, "attempts", "ab")
    assert code == cli.EXIT_BAD_ARGS, lines
    text = " ".join(lines)
    assert "matches 2 rows" in text, text
    assert "item-ab100" in text and "item-ab200" in text, text


def test_a_row_that_exists_with_no_tries_keeps_its_old_answer(tmp_hub, hub_base):
    """The regression this whole slice could break: a real row with zero recorded
    tries is a fact, not a miss, and stays exit 0 with the old sentence."""
    _enqueue(tmp_hub, "item-notried")
    code, lines = _run(tmp_hub, hub_base, "attempts", "item-notried")
    assert code == cli.EXIT_OK, lines
    assert any("no try recorded yet" in line for line in lines), lines
    assert not any("not in this hub" in line for line in lines), lines


def test_an_id_that_is_nowhere_says_so_and_says_what_it_searched(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-find01")
    code, lines = _run(tmp_hub, hub_base, "attempts", "zzzz")
    assert code == cli.EXIT_BAD_ARGS, lines
    text = " ".join(lines)
    assert "zzzz is not in this hub" in text, text
    assert "rows searched" in text, text


# ------------------------------------------------------------------- replay


def test_replay_resolves_a_fragment_and_prints_the_card(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-find01")
    code, lines = _run(tmp_hub, hub_base, "replay", "find01")
    assert code == cli.EXIT_OK, lines
    assert lines[0] == "find01 -> item-find01 (resolved from a fragment)", lines
    assert any("curl" in line for line in lines), lines


def test_replay_keeps_saying_not_in_this_hub_for_a_real_miss(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-find01")
    code, lines = _run(tmp_hub, hub_base, "replay", "zzzz")
    assert code == cli.EXIT_BAD_ARGS, lines
    text = " ".join(lines)
    assert "zzzz is not in this hub" in text, text
    assert "rows searched" in text, text


def test_replay_refuses_an_ambiguous_fragment(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-ab100")
    _enqueue(tmp_hub, "item-ab200")
    code, lines = _run(tmp_hub, hub_base, "replay", "ab")
    assert code == cli.EXIT_BAD_ARGS, lines
    assert "matches 2 rows" in " ".join(lines), lines


# ------------------------------------------------------------------- retry
# The third id-taking verb, and the only one that WRITES: an unconfirmed guess
# here is a row re-armed that nobody asked about, so the resolver runs before the
# POST and an ambiguous fragment spends nothing.


def _fail(tmp_hub, item_id):
    tmp_hub.db.update_item(item_id, status="failed",
                           errorClass="hub-offline", errorCode="connect")


def _status(tmp_hub, item_id):
    return tmp_hub.db.get_item(item_id)["status"]


def test_retry_rearms_the_row_a_fragment_points_at(tmp_hub, hub_base):
    _enqueue(tmp_hub, "item-retry01")
    _fail(tmp_hub, "item-retry01")
    code, lines = _run(tmp_hub, hub_base, "retry", "retry01")
    assert code == cli.EXIT_OK, lines
    assert lines[0] == "resolved: retry01 -> item-retry01", lines
    assert "retried 1 row(s)" in " ".join(lines), lines
    assert _status(tmp_hub, "item-retry01") == "queued", lines


def test_an_ambiguous_retry_refuses_before_it_writes(tmp_hub, hub_base):
    """The falsifiable arm: nothing spent, both rows still failed."""
    _enqueue(tmp_hub, "item-rt100")
    _enqueue(tmp_hub, "item-rt200")
    _fail(tmp_hub, "item-rt100")
    _fail(tmp_hub, "item-rt200")
    code, lines = _run(tmp_hub, hub_base, "retry", "rt")
    assert code == cli.EXIT_BAD_ARGS, lines
    text = " ".join(lines)
    assert "rt matches 2 rows" in text, lines
    assert "nothing was re-armed" in text, lines
    assert _status(tmp_hub, "item-rt100") == "failed", lines
    assert _status(tmp_hub, "item-rt200") == "failed", lines


def test_retry_still_hands_an_absent_id_to_the_hub(tmp_hub, hub_base):
    """A fragment that matches nothing is NOT swallowed by the resolver: the hub's
    own `missing` report stays the authority, and the exit code stays 0 like every
    other retry that asked for rows it did not have."""
    _enqueue(tmp_hub, "item-retry01")
    _fail(tmp_hub, "item-retry01")
    code, lines = _run(tmp_hub, hub_base, "retry", "zzqq")
    assert code == cli.EXIT_OK, lines
    text = " ".join(lines)
    assert "missing 1" in text, lines
    assert not any("resolved:" in line for line in lines), lines
