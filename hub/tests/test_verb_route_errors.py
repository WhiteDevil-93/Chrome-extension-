"""RT-PAGESROUTE: a missing route must not read as "refused", and exit 0 is a lie.

`hub pages` against the running hub — which predates the route — printed
`pages: refused (405)` and exited 0. Two wrongs in one line: "refused" is the
word every other verb reserves for a token problem, so the operator goes looking
for a credential when the fix is a restart; and exit 0 tells a script the
command succeeded. A wrong token then fell into the same branch, because the
verb had no 401 path at all. `hub tail` had the same conflation one step away:
any non-200 answered "refused" with the token exit code.

The convention already exists in this file — `next` and `replay` both answer
`(404, 405)` with "this hub has no /X - restart it onto the current build" and
`EXIT_NO_HUB`. These verbs are being brought into line with it, not given a new
invention.
"""

from __future__ import annotations

import pytest

from hub import cli


def _stub(monkeypatch, status, body):
    def fake_get(base, token, path, *args, **kwargs):
        return status, body
    monkeypatch.setattr(cli, "get", fake_get)


# ---------------------------------------------------------------- controls first


def test_control_pages_answers_on_a_hub_that_has_the_route(tmp_hub):
    out = []
    code = cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert any("payload(s)" in line or "nothing carries a page URL" in line
               for line in out), out


def test_control_tail_answers_on_a_hub_that_has_the_route(tmp_hub):
    out = []
    code = cli.run(["tail"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out


def test_control_pages_still_says_so_when_nothing_is_listening(tmp_hub):
    out = []
    code = cli.run(["pages"], base="http://127.0.0.1:1", token="tok",
                   out=out.append)
    assert code == cli.EXIT_NO_HUB, out
    assert "hub not listening" in "\n".join(out), out


# ------------------------------------------------------------------- the fixes


def test_a_hub_without_the_route_is_told_to_restart(monkeypatch):
    _stub(monkeypatch, 405, {"error": "Method Not Allowed"})
    out = []
    code = cli.verb_pages("http://127.0.0.1:1", "tok", out.append)
    assert code == cli.EXIT_NO_HUB, out
    assert "no /pages" in "\n".join(out), out
    assert "restart" in "\n".join(out), out


def test_a_missing_route_is_not_reported_as_a_token_problem(monkeypatch):
    """The old wording survives nowhere in the new answer."""
    _stub(monkeypatch, 404, {"detail": "Not Found"})
    out = []
    code = cli.verb_pages("http://127.0.0.1:1", "tok", out.append)
    joined = "\n".join(out)
    assert code == cli.EXIT_NO_HUB, out
    assert "refused" not in joined, joined


def test_a_wrong_token_gets_the_token_sentence_and_code(monkeypatch):
    _stub(monkeypatch, 401, {"code": "bad-token"})
    out = []
    code = cli.verb_pages("http://127.0.0.1:1", "tok", out.append)
    joined = "\n".join(out)
    assert code == cli.EXIT_NO_TOKEN, out
    assert "bad-token" in joined, joined
    assert "token" in joined, joined


def test_any_other_answer_names_the_status_instead_of_claiming_success(monkeypatch):
    _stub(monkeypatch, 500, {"code": "boom"})
    out = []
    code = cli.verb_pages("http://127.0.0.1:1", "tok", out.append)
    joined = "\n".join(out)
    assert code != cli.EXIT_OK, out
    assert "500" in joined, joined


def test_tail_names_a_missing_route_instead_of_blaming_the_token(monkeypatch):
    _stub(monkeypatch, 405, {"detail": "Method Not Allowed"})
    out = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", out.append)
    joined = "\n".join(out)
    assert code == cli.EXIT_NO_HUB, out
    assert "no /api/jobs" in joined, joined
    assert "refused" not in joined, joined


def test_tail_still_blames_the_token_for_a_token_answer(monkeypatch):
    """The route branch must not swallow the case it was not meant for."""
    _stub(monkeypatch, 401, {"code": "bad-token"})
    out = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", out.append)
    assert code == cli.EXIT_NO_TOKEN, (code, out)
    assert "refused" in "\n".join(out), out
