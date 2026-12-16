"""RT-LANEDOOR: a demotion that cannot end has stopped measuring anything.

Measured 2026-12-16 from a snapshot of the live `lane_outcomes` ledger:
`cdn.gff.network` held `Lane2Direct ok=37 fail=160` (so `lane_state` says
`demoted`), `Lane3Advanced ok=0 fail=3` (so the promotion gate that exists to
rescue it is disqualified — `ok > 0 or fail < DEMOTE_AFTER` is false), and
`Lane3Widepipe ok=113 fail=0` with a last success 974 s NEWER than the plain
lane's last outcome. The only call to `reset_lane_fail` sat on the advanced arm,
so it never ran, and because the plain lane's own `ts` refreshes on every item,
the seven-day TTL never ages the record out while the host stays busy. The lane
that pulled most of this library was labelled demoted permanently.

These pin the new predicate and prove the exit is now reachable: ordering, not
blame — another lane succeeding on this host after the plain lane's last failure
means the host is serving media, and `reset_lane_fail` clears the streak while
keeping `ok`, `status` and `ts`.
"""

from hub.db import HubDB

from hub import lane_memory

PLAIN = getattr(lane_memory, "PLAIN_LANE", "Lane2Direct")
DEMOTE_AFTER = lane_memory.DEMOTE_AFTER
T = 1_800_000_000.0


def live_shape(**overrides):
    """The ledger shape measured for cdn.gff.network, as plain dicts."""
    per_host = {
        "Lane2Direct": {"ok": 37, "fail": 160, "status": "unavailable", "ts": T},
        "Lane3Advanced": {"ok": 0, "fail": 3, "status": "internal", "ts": T - 40_000},
        "Lane3Widepipe": {"ok": 113, "fail": 0, "status": None, "ts": T + 974},
    }
    per_host.update(overrides)
    return per_host


def test_a_newer_proven_lane_outlives_the_plain_lanes_streak():
    per_host = live_shape()
    # Control: the plain lane really is demoted in this shape, or there would be
    # no punishment to expire.
    assert lane_memory.lane_state(per_host[PLAIN]) == "demoted"
    assert lane_memory.plain_streak_outlived(per_host) is True


def test_an_older_proven_lane_is_not_evidence_of_anything():
    per_host = live_shape(Lane3Widepipe={"ok": 113, "fail": 0, "status": None,
                                         "ts": T - 10})
    assert lane_memory.plain_streak_outlived(per_host) is False


def test_a_lane_still_under_demotion_cannot_clear_another_ones_streak():
    per_host = live_shape(Lane3Widepipe={"ok": 113, "fail": DEMOTE_AFTER,
                                         "status": "blocked", "ts": T + 974})
    assert lane_memory.plain_streak_outlived(per_host) is False


def test_a_streak_below_the_threshold_is_not_a_punishment():
    per_host = live_shape(Lane2Direct={"ok": 37, "fail": DEMOTE_AFTER - 1,
                                       "status": "internal", "ts": T})
    assert lane_memory.lane_state(per_host[PLAIN]) == "proven"
    assert lane_memory.plain_streak_outlived(per_host) is False


def test_a_record_past_the_ttl_cannot_clear_a_streak():
    stale = T - lane_memory.MEMORY_TTL_SEC - 1
    per_host = live_shape(Lane3Widepipe={"ok": 113, "fail": 0, "status": None,
                                         "ts": stale},
                          Lane2Direct={"ok": 37, "fail": 160, "status": "unavailable",
                                       "ts": stale + 10})
    assert lane_memory.plain_streak_outlived(per_host) is False


def test_a_lane_with_no_plain_record_is_not_a_streak():
    assert lane_memory.plain_streak_outlived({}) is False
    assert lane_memory.plain_streak_outlived(
        {"Lane3Widepipe": {"ok": 1, "fail": 0, "status": None, "ts": T}}) is False


def test_the_door_opens_on_a_ledger_written_by_the_db(tmp_path):
    """The same decision, made from rows the writer actually produced.

    `note_lane_outcome` stamps its own `ts`, and two calls in the same host can
    land inside one clock tick, so the ordering the predicate reads is set with
    one UPDATE per host instead of trusting microsecond spacing. Everything else
    — the counters, the demotion, the reset — comes from the real writer.
    """
    db = HubDB(tmp_path / "hub.db")
    for host in ("cdn.gff.network", "a-first.test"):
        db.note_lane_outcome(host, PLAIN, True)
        for _ in range(DEMOTE_AFTER + 1):
            db.note_lane_outcome(host, PLAIN, False, status="unavailable")
        db.note_lane_outcome(host, "Lane3Widepipe", True)
        direct = db.lane_outcomes(host)[PLAIN]
        assert direct["ok"] == 1 and direct["fail"] == DEMOTE_AFTER + 1, (host, direct)
        assert lane_memory.lane_state(direct) == "demoted", (host, direct)
    for host, shift in (("cdn.gff.network", 974), ("a-first.test", -10)):
        db.conn.execute(
            "UPDATE lane_outcomes SET ts = (SELECT ts FROM lane_outcomes "
            "WHERE host = ? AND lane = ?) + ? WHERE host = ? AND lane = 'Lane3Widepipe'",
            (host, PLAIN, shift, host))
    db.conn.commit()

    # The live ordering: the segment lane delivered AFTER the plain lane failed.
    assert lane_memory.plain_streak_outlived(db.lane_outcomes("cdn.gff.network")) is True
    assert db.reset_lane_fail("cdn.gff.network", PLAIN) is True
    after = db.lane_outcomes("cdn.gff.network")[PLAIN]
    assert after["fail"] == 0 and after["ok"] == 1, after
    assert lane_memory.lane_state(after) == "proven", after
    # The lane that opened the door keeps its own clean record.
    wide = db.lane_outcomes("cdn.gff.network")["Lane3Widepipe"]
    assert wide["ok"] == 1 and wide["fail"] == 0, wide
    # The reverse ordering is not evidence: the plain lane failed last, so the
    # streak stands and the predicate says so.
    assert lane_memory.plain_streak_outlived(db.lane_outcomes("a-first.test")) is False
    db.close()
