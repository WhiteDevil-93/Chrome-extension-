"""RT-MOVED: every failed row read "0 B" whatever its last try pulled.

Measured on the live hub 2026-12-15, straight from `hub tail` after one small
download proved the attempts trail writes:

    item-rtam-1797288709   complete  967.8 KB/967.8 KB  Big Buck Bunny 360 10s 1MB.mp4
    item-dcf4a7c8-...      failed              0 B      Tommy Dreams Fucks Johnny... hub-offline/http-410
    item-07cdb521-...      failed              0 B      Sam Vu Gets Fucked By Madino... hub-offline/http-410

The complete row is the only honest one. items.bytesDone is disk truth, and
jobs._terminate_item zeroes it in the same statement that releases the .part —
correct for a retry, which must Range from 0, wrong as a display: a row that
pulled 336 MB through a Tor exit and lost its socket there (item-22a4b07e, the
row that started RT-ATTEMPTBYTES) is indistinguishable on screen from one that
never got a first byte. RT-ATTEMPTBYTES already puts the number on the attempt
row; this is the display reading it back — `hub tail` says "moved 336.0 MB" and
the console row grows the same chip, so the bandwidth a dead exit burned is
visible without opening the trail.
"""

import calendar

import pytest

from hub import cli

# 2026-12-14T22:51:58Z, the minute the live proof ran.
EPOCH = calendar.timegm((2026, 12, 14, 22, 51, 58, 0, 0, 0))


def _enqueue(tmp_hub, item_id, **fields):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": fields.pop("url", f"https://cdn.test/{item_id}.mp4")}]})
    assert response.status_code == 200, response.text
    return item_id


def _died(tmp_hub, item_id, *, moved=None, attempt=0, **fields):
    """A row whose .part left with it: the item reads 0, the trail does not."""
    tmp_hub.db.update_item(item_id, bytesDone=0, **fields)
    if moved is not None:
        tmp_hub.db.record_attempt(item_id, attempt=attempt, lane="server-safe",
                                  outcome="failed", bytesDone=moved,
                                  finishedAt=EPOCH + (60 * attempt))
    return item_id


# ------------------------------------------------------------------- the read


def test_control_no_trail_is_absence_not_zero(tmp_hub):
    """An item with no attempt row must answer nothing, not 0: most of the live
    table predates the trail and a 0 would print "moved 0 B" on 1252 rows."""
    _enqueue(tmp_hub, "moved-none")
    assert tmp_hub.db.last_attempt_bytes() == {}
    assert tmp_hub.db.last_attempt_bytes(["moved-none"]) == {}


def test_the_newest_try_is_the_answer_not_the_biggest(tmp_hub):
    """The retried case. Try 0 pulled 900 KB and died, the .part went with it, try 1
    pulled 100 KB and died too: what the last try burned is 100 KB, which is neither
    the biggest try nor the sum — and the display says so in words, not by arithmetic."""
    _enqueue(tmp_hub, "moved-two")
    _died(tmp_hub, "moved-two", moved=900_000, attempt=0)
    _died(tmp_hub, "moved-two", moved=100, attempt=1)
    assert tmp_hub.db.last_attempt_bytes() == {"moved-two": 100}
    assert tmp_hub.db.last_attempt_bytes(["moved-two"]) == {"moved-two": 100}


def test_a_filtered_read_only_asks_for_the_rows_it_has(tmp_hub):
    """`hub tail` asks for fifteen rows; the console asks for the table. Both go
    through one query, and the filtered read must not answer for items it was not
    asked about."""
    _enqueue(tmp_hub, "moved-a")
    _enqueue(tmp_hub, "moved-b")
    _died(tmp_hub, "moved-a", moved=524_288)
    _died(tmp_hub, "moved-b", moved=1024)
    assert tmp_hub.db.last_attempt_bytes(["moved-a"]) == {"moved-a": 524288}
    assert tmp_hub.db.last_attempt_bytes([]) == {}


# ---------------------------------------------------------------- the response


def test_api_jobs_answers_the_field_and_nulls_when_there_is_no_trail(tmp_hub, pair_token):
    """The console renders from this whitelist and nothing else (RT-API), so the
    key has to be present even when there is nothing to say."""
    _enqueue(tmp_hub, "moved-api-1")
    _died(tmp_hub, "moved-api-1", moved=991_017)
    _enqueue(tmp_hub, "moved-api-2")
    rows = {row["itemId"]: row for row in tmp_hub.client.get("/api/jobs").json()}
    assert rows["moved-api-1"]["lastAttemptBytes"] == 991017
    assert rows["moved-api-2"]["lastAttemptBytes"] is None
    # The limited path the tail uses takes the other branch of the same read.
    limited = {row["itemId"]: row
               for row in tmp_hub.client.get("/api/jobs?limit=5").json()}
    assert limited["moved-api-1"]["lastAttemptBytes"] == 991017


# ------------------------------------------------------------------- the verbs


def _tail(tmp_hub):
    out = []
    code = cli.run(["tail"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    return out


def test_tail_prints_what_a_row_that_died_at_zero_actually_pulled(tmp_hub):
    _enqueue(tmp_hub, "burn-tail-1")
    _died(tmp_hub, "burn-tail-1", moved=991_017,
          errorClass="hub-offline", errorCode="ConnectionError")
    line = next(line for line in _tail(tmp_hub) if "burn-tail-1" in line)
    assert "0 B" in line, line
    assert "moved 967.8 KB" in line, line


def test_tail_stays_quiet_when_the_disk_already_holds_the_bytes(tmp_hub):
    """Control: a row that is still moving, or finished, shows its own number and
    does not get a second one."""
    _enqueue(tmp_hub, "burn-tail-2")
    tmp_hub.db.update_item("burn-tail-2", bytesDone=991_017, bytesTotal=991_017,
                           status="complete")
    tmp_hub.db.record_attempt("burn-tail-2", attempt=0, lane="server-safe",
                              outcome="complete", bytesDone=991_017,
                              finishedAt=EPOCH)
    line = next(line for line in _tail(tmp_hub) if "burn-tail-2" in line)
    assert "967.8 KB/967.8 KB" in line, line
    assert "moved" not in line, line


def test_tail_invents_nothing_for_a_row_with_no_trail(tmp_hub):
    """The falsifier for the 1252 rows that predate the trail."""
    _enqueue(tmp_hub, "burn-tail-3")
    _died(tmp_hub, "burn-tail-3", errorClass="missing-file", errorCode="gone")
    line = next(line for line in _tail(tmp_hub) if "burn-tail-3" in line)
    assert "0 B" in line, line
    assert "moved" not in line, line
