"""RT-LANEAAGE: a demotion line has to say when its evidence is from.

`hub lanes` printed `0ok/46fail/internal=demoted` with no date anywhere, so the
same words covered two opposite facts. Measured 2026-12-16 on the live ledger: 16
of 49 records are demoted and their `ts` ages run from 4 minutes to 55 hours, with
the twelve oldest at 45h or more — a punishment earned this minute and a label
applied two days ago are indistinguishable on the screen the operator reads.

The wording is the load-bearing part, and it is pinned here rather than assumed:
`db.note_lane_outcome` stamps `ts` on EVERY outcome, charged or not, so the only
date on a lane record is "last run", never "last fail". On the corpus's biggest
streak that difference is measurable — `cdn.gff.network/Lane2Direct` sat at
37ok/162fail/unavailable with `ts` four minutes old while its attempt trail dated
the last CHARGED fail at 3.1h (136 attempt rows for that pair, 2 of them charged).
So the clause says `last run`, and adds `not counted` when that last run was an
exonerated one and therefore did not move the counter at all.
"""

import time

from hub import cli
from hub import lane_memory

DEMOTE_AFTER = 3


def _seed(tmp_hub, host, *, fails=0, ok=0, status="internal", age_sec=None):
    """One host's ledger with a `ts` an exact age old, written by the real writer."""
    for _ in range(ok):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", True)
    for _ in range(fails):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", False, status=status)
    if age_sec is not None:
        tmp_hub.db.conn.execute(
            "UPDATE lane_outcomes SET ts = ? WHERE host = ?",
            (time.time() - age_sec, host))
        tmp_hub.db.conn.commit()


def _legend_lines(lines):
    return [line for line in lines if "not the age of the streak" in line]


# --------------------------------------------------------------- _human_age


def test_a_age_young_uses_seconds():
    assert cli._human_age(0) == "0s"
    assert cli._human_age(40) == "40s"
    assert cli._human_age(-9) == "0s"      # clock skew is not a negative age
    assert cli._human_age(59.9) == "59s"


def test_a_age_ages_its_unit():
    assert cli._human_age(252) == "4m"
    assert cli._human_age(3 * 3600 + 6 * 60) == "3h 6m"
    assert cli._human_age(5 * 3600 + 59 * 60) == "5h 59m"
    # Past six hours the minutes say nothing about a punishment, so they go.
    assert cli._human_age(6 * 3600) == "6h"
    assert cli._human_age(20 * 3600) == "20h"
    # A zero remainder unit is dropped, not printed: 1h 0m reads like a bug.
    assert cli._human_age(3600) == "1h"
    assert cli._human_age(86400) == "1d"
    assert cli._human_age(86400 + 3600) == "1d 1h"
    # Two days is where the ledger's real fossils live, so they get days.
    assert cli._human_age(49 * 3600) == "2d 1h"
    assert cli._human_age(2 * 86400 + 6 * 3600) == "2d 6h"
    assert cli._human_age(90 * 86400) == "90d"


def test_an_unreadable_age_is_empty_not_a_question_mark():
    for value in (None, "", "abc", {}):
        assert cli._human_age(value) == "", value


# ---------------------------------------------------------- _lane_run_clause


def test_the_clause_names_a_run_and_never_a_failure():
    now = time.time()
    clause = cli._lane_run_clause({"ts": now - 7 * 3600, "status": "internal"},
                                  now=now)
    assert clause == "[last run 7h ago]", clause
    # Control on the falsifiable claim: the row's `fail` column is not a date, and
    # the clause must not borrow one from it.
    assert "fail" not in clause, clause


def test_the_last_run_of_a_dead_hop_says_it_was_not_counted():
    now = time.time()
    assert cli._lane_run_clause({"ts": now - 7 * 3600, "status": "unavailable"},
                                now=now) == "[last run 7h ago - not counted]"
    # The ledger's own rule, from one source: the same value the writer treats as
    # counts_fail=False is the value the reader marks uncharged.
    assert lane_memory.UNCHARGED_STATUS == "unavailable"
    assert lane_memory.status_charges("unavailable") is False
    assert lane_memory.status_charges("UNAVAILABLE") is False
    for status in ("internal", "blocked", "entitlement", None, "", "http-410"):
        assert lane_memory.status_charges(status) is True, status


def test_a_record_with_no_stamp_gets_no_clause_at_all():
    now = time.time()
    for record, want in ((None, ""), ({}, ""), ({"ts": 0}, ""), ({"ts": None}, ""),
                         ({"ts": "abc"}, ""), ("a record", ""),
                         ([{"ts": now}], ""),
                         ({"ts": now, "status": "internal"}, "[last run 0s ago]"),
                         ({"ts": now - 3600, "status": "unavailable"},
                          "[last run 1h ago - not counted]")):
        assert cli._lane_run_clause(record, now=now) == want, record


# ------------------------------------------------------------------- server


def test_lane_stats_already_carries_the_stamp_the_clause_needs(tmp_hub):
    # No new server key for this feature, and that is the claim under test: the
    # CLI reads `ts` out of the record /lane-stats already returns.
    _seed(tmp_hub, "gff.test", fails=DEMOTE_AFTER, status="unavailable",
          age_sec=7 * 3600)
    body = tmp_hub.client.get("/lane-stats?host=gff.test").json()
    record = body["lanes"]["Lane2Direct"]
    assert body["states"]["Lane2Direct"] == "demoted", body
    assert isinstance(record["ts"], float) and record["ts"] > 0, body
    assert abs((time.time() - record["ts"]) - 7 * 3600) < 120, body


# ------------------------------------------------------------------- verbs


def test_hub_lanes_prints_the_age_of_a_demotion(tmp_hub):
    _seed(tmp_hub, "fossil.test", fails=DEMOTE_AFTER, age_sec=49 * 3600)
    _seed(tmp_hub, "live.test", fails=DEMOTE_AFTER, age_sec=4 * 60 + 30)
    out = []
    code = cli.verb_lanes(f"http://127.0.0.1:{tmp_hub.port}",
                          tmp_hub.config["token"], out.append,
                          hosts=["fossil.test", "live.test"])
    assert code == cli.EXIT_OK, out
    text = "\n".join(out)
    assert "fossil.test" in text and "live.test" in text, out
    # The two facts the line used to blur, now distinct on one screen.
    assert "[last run 2d 1h ago]" in text, out
    assert "[last run 4m ago]" in text, out
    assert len(_legend_lines(out)) == 1, out


def test_a_demotion_whose_last_run_was_a_dead_hop_says_so(tmp_hub):
    _seed(tmp_hub, "hopped.test", fails=4, status="unavailable", age_sec=7 * 3600)
    out = []
    assert cli.verb_lanes(f"http://127.0.0.1:{tmp_hub.port}",
                          tmp_hub.config["token"], out.append,
                          hosts=["hopped.test"]) == cli.EXIT_OK
    line = " ".join(out)
    assert "[last run 7h ago - not counted]" in line, out
    assert "not the age of the streak" in line, out


def test_a_lane_that_was_never_demoted_gets_no_clause_and_no_legend(tmp_hub):
    _seed(tmp_hub, "proven.test", fails=1, ok=2, age_sec=49 * 3600)
    out = []
    assert cli.verb_lanes(f"http://127.0.0.1:{tmp_hub.port}",
                          tmp_hub.config["token"], out.append,
                          hosts=["proven.test"]) == cli.EXIT_OK
    text = "\n".join(out)
    assert "proven.test" in text and "=proven" in text, out
    assert "last run" not in text, out
    assert _legend_lines(out) == [], out


def test_a_record_with_no_stamp_at_all_is_invisible_rather_than_bracketed(tmp_hub):
    # `lane_outcomes.ts` is NOT NULL DEFAULT 0, and fresh_memory drops ts=0 as an
    # out-of-window record — so an unstamped row never reaches the clause and needs
    # no special case. Pinned because the alternative reading ("print 0s ago") would
    # have advertised a run that never happened.
    _seed(tmp_hub, "ancient.test", fails=DEMOTE_AFTER)
    tmp_hub.db.conn.execute("UPDATE lane_outcomes SET ts = 0 WHERE host = ?",
                            ("ancient.test",))
    tmp_hub.db.conn.commit()
    body = tmp_hub.client.get("/lane-stats?host=ancient.test").json()
    assert body["lanes"] == {}, body
    out = []
    assert cli.verb_lanes(f"http://127.0.0.1:{tmp_hub.port}",
                          tmp_hub.config["token"], out.append,
                          hosts=["ancient.test"]) == cli.EXIT_OK
    assert "no lane memory yet" in " ".join(out), out
    assert _legend_lines(out) == [], out


def test_the_census_lines_carry_their_ages(tmp_hub):
    _seed(tmp_hub, "old.test", fails=9, age_sec=49 * 3600)
    _seed(tmp_hub, "new.test", fails=6, age_sec=4 * 60 + 30)
    out = []
    assert cli.verb_lanes_census(f"http://127.0.0.1:{tmp_hub.port}",
                                 tmp_hub.config["token"], out.append) \
        == cli.EXIT_OK
    text = "\n".join(out)
    assert ("old.test  Lane2Direct 0ok/9fail/internal [last run 2d 1h ago]"
            in text), out
    assert "new.test" in text and "[last run 4m ago]" in text, out
    assert len(_legend_lines(out)) == 1, out
