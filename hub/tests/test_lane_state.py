"""RT-LANESTATE: the ledger says something about each lane; the surfaces must say it too.

Measured on the live hub 2026-12-14: 29 lane_outcomes rows holding 172 ok and 340
fail, of which `cdn.gff.network / Lane2Direct` read `ok=37 fail=153 status=internal`
against DEMOTE_AFTER = 3. Nothing was broken — `fail` is a streak that a success
resets — but `lane_order` only reorders candidates, and with widepipe disabled most
hosts have one candidate, so the number described a punishment the dispatcher had no
way to carry out. `hub lanes` printed "37ok/153fail/internal" and the console's Lane
learning panel printed "37 ok / 153 failed", and neither said whether the lane was
working, out of favour, or out of favour with nowhere to go.

Control first, as everywhere: the existing `lanes` shape is pinned before the added
keys are believed, because the console reads that shape and the dispatcher's own hint
is built from the same records.
"""

from hub import lane_memory
from hub import cli


# ---------------------------------------------------------------- the word


def test_lane_state_names_the_measured_row_as_demoted_not_proven():
    """The falsifier for the precedence: 37 successes is a lot of evidence, and
    lane_order still puts this lane in its `back` list because fail >= 3. A state
    function that looked at `ok` first would say "proven" and disagree with the
    order the hub is about to act on."""
    assert lane_memory.lane_state({"ok": 37, "fail": 153, "status": "internal"}) == "demoted"


def test_lane_state_table():
    assert lane_memory.lane_state({"ok": 5, "fail": 0}) == "proven"
    assert lane_memory.lane_state({"ok": 5, "fail": 2}) == "proven"
    assert lane_memory.lane_state({"ok": 5, "fail": 3}) == "demoted"
    # A record stamped with a status but no outcome yet: it exists, and it claims
    # nothing. "unknown" would read like a fault; "seen" reads like a record.
    assert lane_memory.lane_state({"ok": 0, "fail": 0, "status": "blocked"}) == "seen"
    assert lane_memory.lane_state({"ok": 0, "fail": 1}) == "seen"
    # Junk is not a lane to learn from, and must not render as a word.
    assert lane_memory.lane_state(None) == ""
    assert lane_memory.lane_state("nonsense") == ""
    assert lane_memory.lane_state({}) == "seen"
    # A corrupt counter is zero counters, not a traceback.
    assert lane_memory.lane_state({"ok": "many", "fail": None}) == "seen"


def test_demoted_only_names_the_case_where_demotion_cannot_act():
    assert lane_memory.demoted_only({"Lane2Direct": {"ok": 37, "fail": 153}}) is True
    assert lane_memory.demoted_only({"Lane2Direct": {"ok": 37, "fail": 153},
                                     "Lane3Widepipe": {"ok": 69, "fail": 0}}) is False
    assert lane_memory.demoted_only({}) is False
    # A junk record is not a demoted lane, so it cannot make the whole host look
    # exhausted on its own.
    assert lane_memory.demoted_only({"Lane2Direct": {"ok": 0, "fail": 9},
                                     "junk": "not a record"}) is True


def test_the_state_word_and_the_dispatch_order_agree():
    """One rule, two readers. lane_order is what the hub acts on; if a lane it
    sends to the back is not called demoted, the word is decoration."""
    fresh = {"Lane2Direct": {"ok": 37, "fail": 153, "ts": 100.0},
             "Lane3Widepipe": {"ok": 69, "fail": 0, "ts": 200.0}}
    names = ["Lane2Direct", "Lane3Widepipe"]
    ordered = lane_memory.lane_order("cdn.gff.network", names, fresh, now=210.0)
    assert ordered == ["Lane3Widepipe", "Lane2Direct"], ordered
    assert [(lane_memory.lane_state(fresh[lane])) for lane in ordered] == ["proven", "demoted"]


# ---------------------------------------------------------------- the route


def test_control_lane_stats_lanes_shape_is_untouched(tmp_hub):
    """The console builds its rows from this dict; the new keys sit beside it."""
    tmp_hub.db.note_lane_outcome("shape.test", "Lane2Direct", True)
    body = tmp_hub.client.get("/lane-stats?host=shape.test").json()
    record = body["lanes"]["Lane2Direct"]
    assert record["ok"] == 1 and record["fail"] == 0
    assert {"ok", "fail", "status", "ts"} <= set(record)
    assert "state" not in record, "state went into the dispatcher's own shape"


def test_lane_stats_adds_the_reading_and_the_rule(tmp_hub):
    tmp_hub.db.note_lane_outcome("cdn.gff.network", "Lane2Direct", True)
    for _ in range(lane_memory.DEMOTE_AFTER):
        tmp_hub.db.note_lane_outcome("cdn.gff.network", "Lane2Direct", False)
    body = tmp_hub.client.get("/lane-stats?host=cdn.gff.network").json()
    assert body["states"] == {"Lane2Direct": "demoted"}, body
    assert body["demotedOnly"] is True
    assert body["rule"] == {"demoteAfter": lane_memory.DEMOTE_AFTER,
                            "ttlDays": lane_memory.MEMORY_TTL_SEC // 86400}


def test_lane_stats_with_no_memory_answers_empty_not_wrong(tmp_hub):
    body = tmp_hub.client.get("/lane-stats?host=never.seen").json()
    assert body["lanes"] == {} and body["states"] == {}
    # Without this the CLI would append the "all demoted" sentence to a host that
    # has no history at all.
    assert body["demotedOnly"] is False


# ------------------------------------------------------------------- the CLI


def test_hub_lanes_prints_the_state_and_the_dead_end(tmp_hub):
    """The number and the word on one line, so the operator does not have to know
    DEMOTE_AFTER to read the ledger."""
    tmp_hub.db.note_lane_outcome("cdn.gff.network", "Lane2Direct", True)
    for _ in range(lane_memory.DEMOTE_AFTER):
        tmp_hub.db.note_lane_outcome("cdn.gff.network", "Lane2Direct", False)
    base = f"http://127.0.0.1:{tmp_hub.port}"
    out = []
    code = cli.run(["lanes", "cdn.gff.network"], base=base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    line = " ".join(out)
    assert "=demoted" in line, line
    assert "no other lane recorded" in line, line


def test_hub_lanes_does_not_claim_a_dead_end_it_does_not_have(tmp_hub):
    tmp_hub.db.note_lane_outcome("two.lanes", "Lane2Direct", False)
    tmp_hub.db.note_lane_outcome("two.lanes", "Lane3Widepipe", True)
    base = f"http://127.0.0.1:{tmp_hub.port}"
    out = []
    cli.run(["lanes", "two.lanes"], base=base, token=tmp_hub.config["token"],
            out=out.append)
    line = " ".join(out)
    assert "=proven" in line, line
    assert "no other lane recorded" not in line, line
