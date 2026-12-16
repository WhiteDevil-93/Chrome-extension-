"""RT-LANERESET: the ledger had an exit, and no surface could reach it.

`fail` is only cleared by a run (RT-PROBE: `db.reset_lane_fail`), and the run that
would clear it is gated on the promotion rule `ok > 0 or fail < DEMOTE_AFTER`
(RT-LANEDOOR) — the demotion blocks the run that would end the demotion. The snapshot
that made that a documented fact was `cdn.gff.network` holding `Lane2Direct ok=37
fail=160` while `Lane3Widepipe ok=113 fail=0` carried the host, with the advanced lane
disqualified by its own three probe fails, so `reset_lane_fail` never ran and the plain
lane — the one that pulled 5.9 GB of this library — stayed demoted while the host was
busy.

HERETIC-2's handoff #3 (T3) measured the same ledger on the running hub and asked for
hub-side error classes to stop feeding the demotion counter. That part is already in the
code: `note_lane_outcome(counts_fail=)` (RT-EXPIRED, d6dc791) and the `hub-offline` /
`proxy-down` arm of `classify_lane_error` (RT-LANEBLAME, 075c9c0) skip the increment, so
a hub-side death stamps `status` and leaves the streak alone. What is missing is the
historical half: a ledger written by an OLDER build carries those counts, the running hub
predates the fix, and nothing ages a busy host's record out. So the release valve exists
in the database and cannot be pulled from anywhere a person stands.

Shape: one POST, one CLI word. `hub lanes reset <host> [lane]`, lane defaulting to the
plain lane because that is the lane the demotion is about (`lane_memory.PLAIN_LANE`, the
same name `reset_lane_fail` is called with in the worker).

Control rule: the db release is proven to keep `ok`/`status` and clear only the streak
before the route is allowed to advertise it, and the route is proven to be auth-gated like
every other write — a public endpoint that mutates learned state is a bug, not a feature.
"""

import pytest

from hub import cli, lane_memory


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


HOST = "cdn.test"


def _fails(tmp_hub, lane, *, host=HOST, n=3, ok_first=False, status="internal"):
    if ok_first:
        tmp_hub.db.note_lane_outcome(host, lane, True, status="ok")
    for _ in range(n):
        tmp_hub.db.note_lane_outcome(host, lane, False, status=status)
    return tmp_hub.db.lane_outcomes(host)[lane]


def _run(tmp_hub, hub_base, *argv):
    lines = []
    code = cli.run(list(argv), base=hub_base, token=tmp_hub.config["token"],
                   out=lines.append)
    return code, [line for line in lines if line]


# ---------------------------------------------------------------- control


def test_control_the_db_release_clears_the_streak_and_keeps_the_history(tmp_hub):
    """The contract the route inherits: a demoted lane becomes not-demoted, and
    `ok`/`status` survive, because this expires a punishment, not evidence."""
    record = _fails(tmp_hub, lane_memory.PLAIN_LANE, ok_first=True)
    assert record["ok"] == 1 and record["fail"] == 3, record
    assert lane_memory.lane_state(record) == "demoted", record

    assert tmp_hub.db.reset_lane_fail(HOST, lane_memory.PLAIN_LANE) is True
    after = tmp_hub.db.lane_outcomes(HOST)[lane_memory.PLAIN_LANE]
    assert after["fail"] == 0, after
    assert after["ok"] == 1, after
    assert after["status"] == "internal", after
    assert lane_memory.lane_state(after) == "proven", after


def test_control_the_route_is_auth_gated(tmp_hub):
    """No token, no release. A public POST that mutates learned state would let any
    page on the machine reset the hub's mind."""
    tmp_hub.client.headers.pop("authorization", None)
    answer = tmp_hub.client.post("/lane-reset", json={"host": HOST})
    assert answer.status_code in (401, 403), answer.status_code
    assert answer.json().get("code"), answer.text


# ------------------------------------------------------------------- route


def test_the_route_releases_the_plain_lane_by_default(tmp_hub, pair_token):
    _fails(tmp_hub, lane_memory.PLAIN_LANE, ok_first=True)
    answer = tmp_hub.client.post("/lane-reset", json={"host": HOST})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert body["lane"] == lane_memory.PLAIN_LANE, body
    assert body["defaulted"] is True, body
    assert body["cleared"] is True, body
    assert body["before"]["fail"] == 3 and body["after"]["fail"] == 0, body
    assert body["after"]["ok"] == 1, body
    assert body["rule"]["demoteAfter"] == lane_memory.DEMOTE_AFTER, body


def test_a_named_lane_is_released_without_touching_the_other(tmp_hub, pair_token):
    """`reset_lane_fail` clears any nonzero streak, demoted or not — fail=2 is
    under the mark and still goes to 0. The route's job is to show the before/after
    so that is visible rather than inferred, and to leave the other lane alone."""
    _fails(tmp_hub, lane_memory.PLAIN_LANE, n=4)
    _fails(tmp_hub, "Lane3Advanced", n=2)
    answer = tmp_hub.client.post("/lane-reset", json={"host": HOST,
                                                      "lane": "Lane3Advanced"})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert body["cleared"] is True, body
    assert body["defaulted"] is False, body
    assert body["before"]["fail"] == 2 and body["after"]["fail"] == 0, body
    lanes = tmp_hub.db.lane_outcomes(HOST)
    assert lanes[lane_memory.PLAIN_LANE]["fail"] == 4, lanes
    assert lanes["Lane3Advanced"]["fail"] == 0, lanes

    deeper = tmp_hub.client.post("/lane-reset", json={"host": HOST,
                                                      "lane": lane_memory.PLAIN_LANE})
    assert deeper.json()["cleared"] is True, deeper.text
    again = tmp_hub.client.post("/lane-reset", json={"host": HOST,
                                                     "lane": lane_memory.PLAIN_LANE})
    second = again.json()
    assert second["cleared"] is False and second["before"]["fail"] == 0, second


def test_a_host_the_ledger_has_never_seen_is_a_fact_not_an_error(tmp_hub, pair_token):
    answer = tmp_hub.client.post("/lane-reset", json={"host": "never.seen"})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert body["cleared"] is False and body["before"] is None, body


def test_the_host_is_required(tmp_hub, pair_token):
    answer = tmp_hub.client.post("/lane-reset", json={"host": "   "})
    assert answer.status_code == 400, answer.text
    # The hub's error shape: `error` is the class, `code` is the detail.
    assert answer.json().get("error") == "bad-request", answer.text
    assert answer.json().get("code") == "host required", answer.text


# --------------------------------------------------------------------- cli


def test_the_cli_releases_and_shows_what_it_kept(tmp_hub, hub_base):
    _fails(tmp_hub, lane_memory.PLAIN_LANE, ok_first=True)
    code, lines = _run(tmp_hub, hub_base, "lanes", "reset", HOST)
    assert code == cli.EXIT_OK, lines
    text = " ".join(lines)
    assert "demotion cleared" in text, lines
    assert "fail=3 -> fail=0" in text, lines
    assert "kept: status=internal" in text, lines
    assert "lane defaults to" in text, lines
    assert lane_memory.lane_state(
        tmp_hub.db.lane_outcomes(HOST)[lane_memory.PLAIN_LANE]) == "proven", lines


def test_the_cli_says_so_when_there_is_nothing_to_release(tmp_hub, hub_base):
    """Idempotence in the operator's words: the second call must not read like a
    second success."""
    _fails(tmp_hub, lane_memory.PLAIN_LANE, n=3)
    first, _ = _run(tmp_hub, hub_base, "lanes", "reset", HOST)
    assert first == cli.EXIT_OK
    code, lines = _run(tmp_hub, hub_base, "lanes", "reset", HOST)
    assert code == cli.EXIT_OK, lines
    assert "has no fail streak to clear" in " ".join(lines), lines


def test_an_unrecorded_host_is_said_as_no_record(tmp_hub, hub_base):
    code, lines = _run(tmp_hub, hub_base, "lanes", "reset", "never.seen")
    assert code == cli.EXIT_OK, lines
    assert "no ledger record" in " ".join(lines), lines


def test_reset_without_a_host_is_a_usage_error(tmp_hub, hub_base):
    """`lanes reset` cannot fall through to treating the word as a hostname, which
    is what it did before the arm existed: it asked the hub for lane memory about a
    host called "reset" and printed an empty answer."""
    code, lines = _run(tmp_hub, hub_base, "lanes", "reset")
    assert code == cli.EXIT_BAD_ARGS, lines
    assert "usage: hub lanes reset <host>" in " ".join(lines), lines


def test_a_hub_without_the_route_is_named_not_blamed(tmp_hub, hub_base, monkeypatch):
    """The running hub is older than this route, and the honest answer is a restart
    sentence, not a refusal that reads like a token problem."""
    monkeypatch.setattr(cli, "post", lambda base, token, path, payload, **kw: (405, {}))
    code, lines = _run(tmp_hub, hub_base, "lanes", "reset", HOST)
    assert code == cli.EXIT_NO_HUB, lines
    assert "has no /lane-reset" in " ".join(lines), lines
