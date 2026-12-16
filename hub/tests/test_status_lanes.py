"""RT-STATUSLANES: the default screen never mentioned the lane ledger.

A demotion is not a note, it is a routing decision — a demoted lane goes to the
back of the candidate list, so what is demoted decides which road today's media
arrives on. Measured live 2026-12-16 the ledger held **49 records over 37 hosts
with 16 demoted**, and `hub status` printed nothing about any of it; only
`hub lanes census`, a verb that has to be known to be asked, showed it.

Two facts about the request this line costs, both pinned below rather than
assumed: the running hub answers `GET /api/lanes` with **405** (measured — the
unknown-path catch-all is OPTIONS-only), so an older build prints no line rather
than a complaint; and an EMPTY ledger does print, because "asked and learned
nothing" is a different fact from "could not ask".
"""

from hub import cli


def _body(**over):
    body = {"hosts": 37, "allHosts": 37, "records": 49, "truncated": False,
            "census": {"demoted": 16, "proven": 24, "seen": 9}, "entries": [],
            "rule": {"demoteAfter": 3, "ttlDays": 7}, "generatedAt": "x"}
    body.update(over)
    return body


def _patch_get(monkeypatch, replies):
    """Answer /api/lanes with `replies` and everything else like a healthy hub."""
    def fake_get(base, token, path, timeout=8.0):
        if "/api/lanes" in path:
            return replies
        return 200, {}
    monkeypatch.setattr(cli, "get", fake_get)


def _seed(tmp_hub, host, *, fails=0, ok=0, status="internal"):
    for _ in range(ok):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", True)
    for _ in range(fails):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", False, status=status)


# ------------------------------------------------------- the helper, offline


def test_a_populated_ledger_prints_its_size_and_its_states(monkeypatch):
    # Control: the route answers, so the line must exist and carry the counts.
    _patch_get(monkeypatch, (200, _body()))
    line = cli._lanes_line("http://h", "t")
    assert line.startswith("lanes   49 record(s) over 37 host(s)"), line
    assert "16 demoted, 24 proven, 9 seen" in line, line
    assert "hub lanes census" in line, line


def test_an_old_hub_that_answers_405_prints_nothing_at_all(monkeypatch):
    _patch_get(monkeypatch, (405, {"detail": "Method Not Allowed"}))
    assert cli._lanes_line("http://h", "t") == ""


def test_a_hub_that_is_not_there_prints_nothing_here_either(monkeypatch):
    _patch_get(monkeypatch, (0, {}))
    assert cli._lanes_line("http://h", "t") == ""


def test_a_non_json_answer_is_not_a_ledger(monkeypatch):
    _patch_get(monkeypatch, (200, "not json"))
    assert cli._lanes_line("http://h", "t") == ""


def test_an_empty_ledger_says_so_rather_than_staying_silent(monkeypatch):
    _patch_get(monkeypatch, (200, _body(records=0, hosts=0, census={})))
    line = cli._lanes_line("http://h", "t")
    assert "nothing recorded yet" in line, line
    assert "hub lanes census" not in line, line


def test_a_census_that_stopped_says_it_stopped(monkeypatch):
    _patch_get(monkeypatch, (200, _body(hosts=50, allHosts=62, truncated=True)))
    line = cli._lanes_line("http://h", "t")
    assert "[62 hosts in the ledger, newest 50 typed]" in line, line


def test_the_pointer_only_rides_a_real_demotion(monkeypatch):
    _patch_get(monkeypatch, (200, _body(census={"proven": 24, "seen": 9})))
    line = cli._lanes_line("http://h", "t")
    assert "hub lanes census" not in line, line
    assert "16 demoted" not in line, line
    assert "24 proven, 9 seen" in line, line


# ------------------------------------------------------------- the screen


def test_status_prints_the_lane_line_once_after_the_table(tmp_hub):
    _seed(tmp_hub, "gff.test", fails=4)
    out = []
    assert cli.run(["status"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    lanes = [line for line in out if line.startswith("lanes ")]
    assert len(lanes) == 1, out
    assert "1 record(s) over 1 host(s)" in lanes[0], out
    assert "1 demoted" in lanes[0], out
    table = [i for i, line in enumerate(out) if line.startswith("table ")]
    assert table and out.index(lanes[0]) > table[0], out


def test_status_on_a_fresh_hub_says_the_ledger_is_empty(tmp_hub):
    out = []
    assert cli.run(["status"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    assert any("nothing recorded yet" in line for line in out), out


def test_a_hub_without_the_route_still_prints_the_rest_of_the_screen(tmp_hub,
                                                                    monkeypatch):
    # The 405 case end to end: the line is absent, and nothing else moves.
    real_get = cli.get

    def fake_get(base, token, path, timeout=8.0):
        if "/api/lanes" in path:
            return 405, {"detail": "Method Not Allowed"}
        return real_get(base, token, path, timeout)

    monkeypatch.setattr(cli, "get", fake_get)
    out = []
    assert cli.run(["status"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    text = "\n".join(out)
    assert not [line for line in out if line.startswith("lanes ")], out
    assert "table " in text, out
