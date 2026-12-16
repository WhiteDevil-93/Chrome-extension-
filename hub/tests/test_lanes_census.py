"""RT-LANESCENSUS: one ask for what the hub has learned about every host.

`/lane-stats` answers one host per request and `hub lanes` takes its host list
from the newest rows, so on the live hub it printed 2 hosts of the 28 in the
ledger and the demotions the operator needs were in the 26 it did not mention.
`/api/lanes` returns the ledger with the same per-host shape the dispatcher reads
plus a census; `hub lanes census` prints the census and only the hosts holding a
demoted lane, worst streak first.
"""

from hub import cli

DEMOTE_AFTER = 3


def _seed(tmp_hub, host, plain_fails, widepipe_ok=0, plain_ok=0):
    """One host's ledger, written by the real writer."""
    for _ in range(plain_ok):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", True)
    for _ in range(plain_fails):
        tmp_hub.db.note_lane_outcome(host, "Lane2Direct", False, status="internal")
    for _ in range(widepipe_ok):
        tmp_hub.db.note_lane_outcome(host, "Lane3Widepipe", True)


def _body(tmp_hub, query=""):
    response = tmp_hub.client.get(f"/api/lanes{query}")
    assert response.status_code == 200, response.text
    return response.json()


def test_an_empty_ledger_answers_zero_rather_than_nothing(tmp_hub):
    body = _body(tmp_hub)
    # Control: the route exists and answers before any lane has run.
    assert body["hosts"] == 0 and body["records"] == 0, body
    assert body["entries"] == [] and body["truncated"] is False, body
    assert body["rule"]["demoteAfter"] == DEMOTE_AFTER, body
    assert body["generatedAt"].endswith("Z"), body


def test_the_census_counts_the_states_the_dispatcher_reads(tmp_hub):
    _seed(tmp_hub, "demoted-only.test", plain_fails=5, plain_ok=1)
    _seed(tmp_hub, "rescued.test", plain_fails=4, plain_ok=2, widepipe_ok=7)
    _seed(tmp_hub, "clean.test", plain_fails=0, plain_ok=3)
    body = _body(tmp_hub)
    assert body["hosts"] == 3 and body["allHosts"] == 3, body
    # demoted-only.test: Lane2Direct only          -> 1 record, demoted
    # rescued.test:     Lane2Direct + Lane3Widepipe -> 2 records, demoted + proven
    # clean.test:       Lane2Direct ok=3 fail=0     -> 1 record, proven
    assert body["records"] == 4, body
    assert body["truncated"] is False, body
    assert body["census"] == {"demoted": 2, "proven": 2}, body
    by_host = {entry["host"]: entry for entry in body["entries"]}
    assert by_host["demoted-only.test"]["demotedOnly"] is True, body
    assert by_host["rescued.test"]["demotedOnly"] is False, body
    assert by_host["clean.test"]["states"] == {"Lane2Direct": "proven"}, body


def test_a_limit_truncates_and_says_so(tmp_hub):
    _seed(tmp_hub, "a.test", plain_fails=3)
    _seed(tmp_hub, "b.test", plain_fails=4)
    _seed(tmp_hub, "c.test", plain_fails=5)
    body = _body(tmp_hub, "?limit=1")
    assert body["hosts"] == 1, body
    assert body["allHosts"] == 3 and body["truncated"] is True, body


def test_a_bad_limit_is_refused_loudly(tmp_hub):
    for query in ("?limit=abc", "?limit=0", "?limit=-2"):
        response = tmp_hub.client.get(f"/api/lanes{query}")
        assert response.status_code == 400, (query, response.text)
        assert response.json().get("error") == "bad-request", (query, response.text)


def test_the_census_verb_lists_the_demoted_hosts_worst_first(tmp_hub):
    _seed(tmp_hub, "mild.test", plain_fails=DEMOTE_AFTER, plain_ok=1)
    _seed(tmp_hub, "severe.test", plain_fails=9, plain_ok=1)
    _seed(tmp_hub, "clean.test", plain_fails=0, plain_ok=2)
    out = []
    code = cli.run(["lanes", "census"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    head = out[0]
    assert head.startswith("lanes  "), out
    assert "over 3 host(s)" in head, out
    assert "demoted 2" in head and "demote at 3" in head, out
    body = [line for line in out[1:]]
    assert body and "severe.test" in body[0], body
    assert "9fail" in body[0] and "=demoted" not in body[0], body
    assert "mild.test" in "".join(body), body
    # A host with nothing demoted is not listed, and a host with nothing else
    # recorded says what that means.
    assert "clean.test" not in "".join(body), body
    assert "nowhere to move the item" in body[0], body


def test_the_census_verb_caps_its_lines(tmp_hub):
    _seed(tmp_hub, "one.test", plain_fails=3)
    _seed(tmp_hub, "two.test", plain_fails=8)
    out = []
    assert cli.run(["lanes", "census", "1"],
                   base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    assert any("two.test" in line for line in out), out
    assert any("1 more host(s)" in line for line in out), out


def test_the_census_verb_names_the_restart_on_an_older_hub(monkeypatch):
    # Measured live: the running hub answers an unknown GET with 405, not 404,
    # and the operator's action is a restart - not a broken ledger.
    monkeypatch.setattr(cli, "get", lambda *a, **k: (405, {}))
    out = []
    assert cli.verb_lanes_census("http://127.0.0.1:1", "tok", out.append) \
        == cli.EXIT_NO_HUB
    assert "/api/lanes" in " ".join(out) and "restart" in " ".join(out), out


def test_an_empty_ledger_verb_says_the_ledger_is_empty(tmp_hub):
    out = []
    assert cli.verb_lanes_census(f"http://127.0.0.1:{tmp_hub.port}",
                                 tmp_hub.config["token"], out.append) == cli.EXIT_OK
    assert "nothing recorded yet" in " ".join(out), out
