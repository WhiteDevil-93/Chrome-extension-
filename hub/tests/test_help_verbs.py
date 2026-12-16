"""RT-HELPVERBS: `hub help` was a word list, not a manual.

Measured 2026-12-16 before this existed: `hub help` printed 16 verb names and no
arguments at all, while the parse behind them accepted twelve distinct shapes;
per-verb help was honoured by exactly two verbs (`retry`, `pull`) — the rest took
`-h` as an argument, so `hub bootlog -h` answered `'-h' is not a line count` rc 6
and `hub lanes -h` answered `-h: no lane memory yet` rc 0. And `hub lanes rest`
was indistinguishable from `hub lanes bogus.com`: an unrecognised first argument
becomes a hostname, so a misspelt sub-verb bought the host a clean bill of health
nobody had earned. The screen that now points at `hub lanes census` (RT-STATUSLANES)
was pointing at a sub-verb help had never mentioned.

Every arm below is offline — `cli.get` is stubbed — because "what can I type" is a
question a shell can ask with no hub running, and the help path is asserted to make
no request at all rather than to make a cheap one.
"""

import pytest

from hub import cli


def _stub(monkeypatch, replies=None, explode=False):
    """Answer /lane-stats and friends from `replies`; `explode` proves no ask."""
    calls = []

    def fake_get(base, token, path, timeout=8.0):
        calls.append(path)
        if explode:
            raise AssertionError(f"help made a round trip: {path}")
        return (replies or {}).get(path.split("?")[0], (200, {}))

    monkeypatch.setattr(cli, "get", fake_get)
    return calls


def _lanes_body(**over):
    body = {"host": "x", "lanes": {}, "states": {}, "trail": {},
            "demotedOnly": False, "rule": {"demoteAfter": 3, "ttlDays": 7}}
    body.update(over)
    return body


# ------------------------------------------------------------- the table


def test_every_verb_has_exactly_one_argument_shape():
    # The drift guard: a verb that ships without a shape goes red here instead of
    # working invisibly forever.
    named = [name for name, _shape in cli.VERB_ARGS]
    assert len(named) == len(set(named)) == len(cli.VERBS), named
    assert set(named) == set(cli.VERBS), (set(cli.VERBS) - set(named),
                                         set(named) - set(cli.VERBS))


def test_the_shapes_are_the_words_the_parsers_already_accept():
    shapes = dict(cli.VERB_ARGS)
    # `next` only routes these four browser words, and no others.
    for word in ("tor", "onion", "chrome", "clearnet"):
        assert word in shapes["next"], shapes["next"]
        assert word in cli.BROWSER_WORDS, word
    assert "expired" in shapes["prune"], shapes["prune"]     # prune's own default
    assert cli.EXIT_BAD_ARGS == 6 and cli.EXIT_OK == 0       # the codes help quotes
    for lane_word in ("census", "all", "reset"):
        assert lane_word in shapes["lanes"], shapes["lanes"]


def test_help_prints_a_shape_line_for_every_verb():
    out = []
    assert cli.main(["help"], out=out.append) == cli.EXIT_OK
    shape_lines = [line for line in out
                   if line.startswith("  ") and line.strip().split()[0] in dict(cli.VERB_ARGS)]
    assert len(shape_lines) == len(cli.VERBS), out
    text = "\n".join(out)
    # Two shapes nobody could previously discover from the CLI itself.
    assert "census|all" in text, out
    assert "[--tor | --via host:port] <url> [name]" in text, out
    assert "hub lanes census" in text, out


# --------------------------------------------------------- per-verb help


def test_a_verb_can_ask_for_help_with_no_hub_at_all(monkeypatch):
    _stub(monkeypatch, explode=True)
    out = []
    code = cli.run(["lanes", "-h"], base="http://127.0.0.1:1", token="t",
                   out=out.append)
    assert code == cli.EXIT_OK, out
    assert any("census|all" in line for line in out), out
    assert any("hub help lists every verb" in line for line in out), out


@pytest.mark.parametrize("word", ["-h", "--help", "help"])
def test_the_three_help_words_work_on_a_verb_that_took_them_as_an_argument(
        monkeypatch, word):
    _stub(monkeypatch, explode=True)
    for verb in ("bootlog", "suspect", "routes", "throughput", "tail"):
        out = []
        assert cli.run([verb, word], base="http://127.0.0.1:1", token="t",
                       out=out.append) == cli.EXIT_OK, (verb, word, out)
        assert out[0].strip().startswith(verb), (verb, out)


def test_retry_and_pull_keep_their_longer_usage(monkeypatch):
    # Measured: these two verbs already honoured help, with a better message than
    # one line can carry. This must shorten nothing.
    _stub(monkeypatch, explode=True)
    out = []
    assert cli.run(["retry", "-h"], base="http://127.0.0.1:1", token="t",
                   out=out.append) == cli.EXIT_OK
    assert "usage: hub retry" in " ".join(out), out
    out = []
    assert cli.run(["pull", "--help"], base="http://127.0.0.1:1", token="t",
                   out=out.append) == cli.EXIT_OK
    assert "usage: hub pull" in " ".join(out), out


def test_a_real_first_argument_is_still_not_help(monkeypatch):
    _stub(monkeypatch, {"/lane-stats": (200, _lanes_body(
        lanes={"Lane2Direct": {"ok": 2, "fail": 0, "status": None,
                               "ts": __import__("time").time()}}))})
    out = []
    assert cli.run(["lanes", "cdn.gff.network"], base="http://127.0.0.1:1",
                   token="t", out=out.append) == cli.EXIT_OK
    text = " ".join(out)
    assert "hub help lists every verb" not in text, out
    assert "cdn.gff.network" in text, out


# ------------------------------------------------------------ lanes hint


def test_a_named_host_with_no_ledger_row_names_the_subverbs(monkeypatch):
    _stub(monkeypatch, {"/lane-stats": (200, _lanes_body())})
    out = []
    assert cli.run(["lanes", "rest"], base="http://127.0.0.1:1", token="t",
                   out=out.append) == cli.EXIT_OK
    text = " ".join(out)
    assert "no lane memory yet" in text, out
    assert "hub lanes census | hub lanes reset" in text, out


def test_an_unnamed_empty_host_is_not_called_a_typo(monkeypatch):
    # Hosts taken from the newest rows: an empty ledger for one of them is a fact
    # about the ledger, not a misspelling.
    _stub(monkeypatch, {"/lane-stats": (200, _lanes_body())})
    monkeypatch.setattr(cli, "newest_hosts", lambda base, token: ["a.test"])
    out = []
    assert cli.verb_lanes("http://127.0.0.1:1", "t", out.append) == cli.EXIT_OK
    text = " ".join(out)
    assert "no lane memory yet" in text, out
    assert "sub-verb meant" not in text, out


def test_a_host_the_ledger_has_needs_no_hint(monkeypatch):
    _stub(monkeypatch, {"/lane-stats": (200, _lanes_body(
        lanes={"Lane2Direct": {"ok": 1, "fail": 4, "status": "internal",
                               "ts": __import__("time").time() - 3600}},
        states={"Lane2Direct": "demoted"}))})
    out = []
    assert cli.run(["lanes", "gff.test"], base="http://127.0.0.1:1", token="t",
                   out=out.append) == cli.EXIT_OK
    text = " ".join(out)
    assert "sub-verb meant" not in text, out
    # and RT-LANEAAGE's clause still rides the same line
    assert "[last run 1h ago]" in text, out
