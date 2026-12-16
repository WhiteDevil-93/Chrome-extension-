"""RT-CLITOKEN: the hub CLI must resolve its token in the hub's own order.

The hub picks its token as `ABLIERATED_HUB_TOKEN` > credential store > a legacy
on-disk token > fresh generation (`__main__.py:85`), and config.json on disk keeps
none of it (measured on this machine: 12 keys, no `token`). The CLI read only the
credential store, so against a hub started with the env var and an empty store every
verb printed `hub: no token to ask with` and exited 2 — while the quieter failure, a
store holding an older token, presented that stale token and reported `refused
(bad-token)`, blaming the operator's credential for the launcher's choice.

No live hub needed: every arm aims at a port nothing listens on, because the token
is resolved before the first request, and the two answers are two different exit
codes (2 = nothing to ask with, 4 = nothing listening). That gap is the whole test.
"""

import pytest

from hub import cli

DEAD = "http://127.0.0.1:1"


@pytest.fixture(autouse=True)
def _no_environment_token(monkeypatch):
    """Own the env var, so a developer shell with it set cannot move the results."""
    monkeypatch.delenv("ABLIERATED_HUB_TOKEN", raising=False)


def _store(monkeypatch, value):
    monkeypatch.setattr(cli, "_keychain_get", lambda: value)


def _ask(verb="tail"):
    lines = []
    code = cli.run([verb], base=DEAD, out=lines.append)
    return code, lines


def test_control_a_token_from_the_store_reaches_the_wire(monkeypatch):
    """Control first: with the store answering and the env quiet, the same dead port
    is a NO_HUB rather than a NO_TOKEN — so every arm below measures token
    resolution, not networking, and the two codes are demonstrably distinct."""
    _store(monkeypatch, "stored-token")
    code, lines = _ask()
    assert code == cli.EXIT_NO_HUB, lines
    assert cli.EXIT_NO_HUB != cli.EXIT_NO_TOKEN
    assert not any("no token" in line for line in lines)


def test_an_explicit_token_against_a_dead_hub_is_no_hub():
    lines = []
    code = cli.run(["tail"], base=DEAD, token="explicit", out=lines.append)
    assert code == cli.EXIT_NO_HUB
    assert "not listening" in " ".join(lines)


def test_the_environment_token_is_used_when_the_store_is_empty(monkeypatch):
    """The measured bug: rc was 2 with the env var set. Must be 4 — a dead hub."""
    _store(monkeypatch, None)
    monkeypatch.setenv("ABLIERATED_HUB_TOKEN", "env-token")
    code, lines = _ask()
    assert code == cli.EXIT_NO_HUB, lines
    assert not any("no token" in line for line in lines)


def test_the_environment_token_beats_a_stale_store_entry(monkeypatch):
    """The quieter half: a store holding an older token used to win the read."""
    _store(monkeypatch, "older-store-token")
    monkeypatch.setenv("ABLIERATED_HUB_TOKEN", "env-token")
    assert cli.client_token() == "env-token"


def test_the_store_is_still_the_answer_when_the_environment_is_silent(monkeypatch):
    """No regression: unset env must not become 'no token' when the store answers."""
    _store(monkeypatch, "stored-token")
    assert cli.client_token() == "stored-token"
    code, lines = _ask()
    assert code == cli.EXIT_NO_HUB, lines


def test_an_empty_environment_and_store_says_which_two_places_it_looked(monkeypatch):
    _store(monkeypatch, None)
    code, lines = _ask()
    assert code == cli.EXIT_NO_TOKEN
    text = " ".join(lines)
    assert "ABLIERATED_HUB_TOKEN" in text and "ablierated-hub/token" in text


def test_a_blank_environment_variable_does_not_count_as_a_token(monkeypatch):
    """A launcher that exports the var empty is a launcher that did not set it."""
    _store(monkeypatch, "stored-token")
    monkeypatch.setenv("ABLIERATED_HUB_TOKEN", "   ")
    assert cli.client_token() == "stored-token"
