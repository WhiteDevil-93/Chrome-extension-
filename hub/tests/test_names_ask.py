"""RT-NAMESASK: `hub names preview` must not report itself as the repair.

Measured on the live hub before this change: `hub names preview` and
`hub names fix` answered **byte-identically** —
`hub names fix: this hub has no /api/names/fix - restart it onto the current build`,
rc 4 for both. Both asks ride one route (a preview is `?dryRun=1` on
`/api/names/fix`, and the server echoes `dryRun` back in the reply), so naming the
route was right and naming the *ask* was the part that went missing. On a non-200
the old line said `nothing renamed`, which is a promise about a run the operator
never asked for when they asked for a preview.

Every arm is offline: `cli.post` is stubbed, because the sentence under test is a
failure path and a failure path should not need a hub.
"""

import pytest

from hub import cli


def _reply(**over):
    body = {"dryRun": True, "candidates": 9, "wouldRepair": 4, "repaired": 0,
            "bytes": 0, "refused": 0, "unchanged": 0, "journal": None,
            "moves": [], "refusals": []}
    body.update(over)
    return body


def _stub_post(monkeypatch, answer):
    """Return `answer` from the repair route and record the query it was given."""
    seen = []

    def fake_post(base, token, path, payload, timeout=8.0):
        seen.append(path)
        return answer

    monkeypatch.setattr(cli, "post", fake_post)
    return seen


@pytest.mark.parametrize("word,ask", [("preview", "preview"), ("fix", "fix")])
def test_the_missing_route_names_the_ask_that_was_made(monkeypatch, word, ask):
    # Control first: the route asked for is the route the code says it asked for.
    seen = _stub_post(monkeypatch, (405, {"detail": "Method Not Allowed"}))
    out = []
    code = cli.verb_names("http://h", "t", out.append, action=word)
    assert code == cli.EXIT_NO_HUB, out
    assert ("dryRun=1" in seen[0]) == (ask == "preview"), seen
    line = " ".join(out)
    assert line.startswith(f"hub names {ask}:"), out
    if ask == "preview":
        assert "dry run" in line, out
    else:
        assert "dry run" not in line, out


def test_the_dry_alias_reaches_the_verb_as_a_preview(monkeypatch):
    # The alias is the parse's business, not the verb's: `run` maps dry -> preview,
    # and only that mapping is what makes `hub names dry` read as a preview.
    seen = _stub_post(monkeypatch, (405, {}))
    out = []
    code = cli.run(["names", "dry"], base="http://127.0.0.1:1", token="t",
                   out=out.append)
    assert code == cli.EXIT_NO_HUB, out
    assert "dryRun=1" in seen[0], seen
    assert " ".join(out).startswith("hub names preview:"), out


def test_the_two_asks_no_longer_print_the_same_sentence(monkeypatch):
    _stub_post(monkeypatch, (405, {}))
    preview, fix = [], []
    cli.verb_names("http://h", "t", preview.append, action="preview")
    cli.verb_names("http://h", "t", fix.append, action="fix")
    assert preview != fix, (preview, fix)


def test_a_refused_preview_promises_nothing_about_renames(monkeypatch):
    _stub_post(monkeypatch, (500, {"error": "boom"}))
    out = []
    assert cli.verb_names("http://h", "t", out.append, action="preview") \
        == cli.EXIT_NO_HUB
    line = " ".join(out)
    assert "no preview to read" in line, out
    assert "nothing renamed" not in line, out


def test_a_refused_repair_still_says_what_it_did_not_do(monkeypatch):
    _stub_post(monkeypatch, (500, {"error": "boom"}))
    out = []
    assert cli.verb_names("http://h", "t", out.append, action="fix") \
        == cli.EXIT_NO_HUB
    line = " ".join(out)
    assert "nothing renamed" in line, out
    assert "no preview to read" not in line, out


def test_a_successful_preview_still_reads_as_a_preview(monkeypatch):
    # The success path is the control on the whole verb: this slice must not have
    # touched the shape the reply is read from.
    _stub_post(monkeypatch, (200, _reply()))
    out = []
    assert cli.verb_names("http://h", "t", out.append, action="preview") \
        == cli.EXIT_OK
    text = " ".join(out)
    assert "would rename 4 file(s)" in text, out
    assert "renamed 4" not in text, out
    assert "this was a preview" in text, out


def test_a_successful_repair_reads_as_a_repair_with_its_journal(monkeypatch):
    _stub_post(monkeypatch, (200, _reply(dryRun=False, wouldRepair=2, repaired=2,
                                         journal="A:/Downloads/.names-repair.jsonl")))
    out = []
    assert cli.verb_names("http://h", "t", out.append, action="fix") == cli.EXIT_OK
    text = " ".join(out)
    assert "renamed 2 file(s)" in text, out
    assert "would rename" not in text, out
    assert "journal A:/Downloads/.names-repair.jsonl" in text, out
