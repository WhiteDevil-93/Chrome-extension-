"""RT-TRYWORD: one item answered two different try numbers.

`hub replay` printed `try 1` for a first try (`retryAttempt` + 1) and `hub
attempts` printed `try 0` (the raw column) — measured on the live hub on
2026-12-15 against item-rtam-1797288709, the one small file enqueued to prove
the attempts trail was writing at all:

    try 0  server-safe  complete  0m 7s  967.8 KB  via socks5h://127.0.0.1:9055
    replay item-rtam-1797288709  complete  try 1  server-safe

Two verbs, one row, two answers about how many tries it took — and nothing in
the suite rendered the attempts card, so the drift had no owner. The card also
carried no wall time: `attempts.finishedAt` is the bare epoch float
`time.time()` wrote (that row read 1797288718.1176167) while `items.startedAt`
is an ISO-8601 Z string, and the CLI printed neither. Spacing is what makes the
trail worth having — four tries in eight seconds is a lane, four tries over two
hours is an operator pushing Retry — so the epoch is now rendered, in UTC, the
same clock the item row's ISO stamp is on.
"""

import calendar
import re

import pytest

from hub import cli

# 2026-12-14T22:51:58Z, the minute the live proof ran.
EPOCH = calendar.timegm((2026, 12, 14, 22, 51, 58, 0, 0, 0))


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _enqueue(tmp_hub, item_id, **fields):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": fields.get("url", f"https://cdn.test/{item_id}.mp4")}]})
    assert response.status_code == 200, response.text


def _record(tmp_hub, item_id, *, attempt=0, **fields):
    tmp_hub.db.record_attempt(item_id, attempt=attempt,
                              lane=fields.pop("lane", "server-safe"),
                              outcome=fields.pop("outcome", "complete"),
                              finishedAt=fields.pop("finishedAt", EPOCH), **fields)


def _try_word(line):
    found = re.search(r"\btry (\d+)\b", line)
    return int(found.group(1)) if found else None


# ---------------------------------------------------------------- the unit

@pytest.mark.parametrize("value,expect", [
    (EPOCH, "22:51:58"),
    (EPOCH + 2, "22:52:00"),
    (0, "00:00:00"),
    (None, ""),
    ("", ""),
    ("not a time", ""),
])
def test_the_clock_is_the_stored_epoch_read_in_utc(value, expect):
    """Control first: a real epoch renders, and it renders on the same clock the
    item row's ISO Z stamp uses. The empty answers are the defensive arm —
    finishedAt is NOT NULL in the schema, so a card built from anything else
    gets a gap rather than a phantom time."""
    assert cli._human_clock(value) == expect


# ------------------------------------------------------------------ the card

def test_control_the_card_prints_what_the_trail_holds(tmp_hub, hub_base):
    """Before arguing about words, the row and its one attempt must exist and the
    verb must reach them: lane, outcome, ms, bytes and the hop all come back."""
    _enqueue(tmp_hub, "tryword-1")
    _record(tmp_hub, "tryword-1", ms=7311, bytesDone=991017,
            proxy="socks5h://127.0.0.1:9055")
    out = []
    assert cli.run(["attempts", "tryword-1"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    first = out[0]
    assert "server-safe" in first, first
    assert "complete" in first, first
    assert "0m 7s" in first, first
    assert "967.8 KB" in first, first
    assert "via socks5h://127.0.0.1:9055" in first, first
    assert "(1 recorded attempt(s) for tryword-1, times UTC)" in out[1], out


def test_the_two_cards_agree_on_which_try_it_was(tmp_hub, hub_base):
    """The falsifier for the drift, on a first try: replay said 1, attempts said
    0. One row, one number, whichever verb is asked."""
    _enqueue(tmp_hub, "tryword-2")
    _record(tmp_hub, "tryword-2", ms=1200)
    token = tmp_hub.config["token"]
    card = []
    assert cli.run(["attempts", "tryword-2"], base=hub_base, token=token,
                   out=card.append) == cli.EXIT_OK
    sheet = []
    assert cli.run(["replay", "tryword-2"], base=hub_base, token=token,
                   out=sheet.append) == cli.EXIT_OK
    assert _try_word(card[0]) == 1, card
    assert _try_word(sheet[0]) == 1, sheet
    assert _try_word(card[0]) == _try_word(sheet[0])


def test_a_retry_is_the_second_try_on_both_cards(tmp_hub, hub_base):
    """The number has to survive the case it exists for. Two recorded tries plus
    retryAttempt 1: the newest try on each card is try 2, and the card still
    shows both, oldest first, each with its own spacing."""
    _enqueue(tmp_hub, "tryword-3")
    tmp_hub.db.update_item("tryword-3", retryAttempt=1)
    _record(tmp_hub, "tryword-3", attempt=0, outcome="failed", ms=7000,
            errorClass="proxy-down", errorCode="ConnectionError",
            finishedAt=EPOCH)
    _record(tmp_hub, "tryword-3", attempt=1, ms=6000, finishedAt=EPOCH + 3600)
    token = tmp_hub.config["token"]
    card = []
    assert cli.run(["attempts", "tryword-3"], base=hub_base, token=token,
                   out=card.append) == cli.EXIT_OK
    assert len(card) == 3, card
    assert _try_word(card[0]) == 1, card
    assert _try_word(card[1]) == 2, card
    assert "proxy-down/ConnectionError" in card[0], card
    assert "22:51:58" in card[0], card
    assert "23:51:58" in card[1], card
    sheet = []
    assert cli.run(["replay", "tryword-3"], base=hub_base, token=token,
                   out=sheet.append) == cli.EXIT_OK
    assert _try_word(sheet[0]) == 2, sheet


def test_a_failure_row_names_the_hop_that_died(tmp_hub, hub_base):
    """The card's whole purpose is the failed case; a proxy-down death keeps its
    class, its code and its hop after the wording change."""
    _enqueue(tmp_hub, "tryword-4")
    _record(tmp_hub, "tryword-4", outcome="failed", ms=900,
            errorClass="proxy-down", errorCode="ConnectionError",
            proxy="socks5h://127.0.0.1:9055")
    out = []
    assert cli.run(["attempts", "tryword-4"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    assert "try 1" in out[0], out
    assert "failed" in out[0], out
    assert "proxy-down/ConnectionError" in out[0], out
    assert "via socks5h://127.0.0.1:9055" in out[0], out


def test_no_clock_claimed_when_the_rows_carry_no_time(tmp_hub, hub_base, monkeypatch):
    """Footer honesty: the UTC label is only earned when the card actually
    printed a time. Forced by emptying finishedAt at the route rather than the
    schema, which will not hold a NULL there."""
    _enqueue(tmp_hub, "tryword-5")
    _record(tmp_hub, "tryword-5", ms=500)
    monkeypatch.setattr(cli, "get", lambda *args, **kwargs: (200, {
        "itemId": "tryword-5",
        "attempts": [{"itemId": "tryword-5", "attempt": 0, "lane": "server-safe",
                      "outcome": "complete", "errorClass": None, "errorCode": None,
                      "ms": 500, "bytesDone": None, "proxy": None,
                      "finishedAt": None}],
    }))
    out = []
    assert cli.run(["attempts", "tryword-5"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    assert "22:51:58" not in out[0], out
    assert out[1] == "(1 recorded attempt(s) for tryword-5)", out
