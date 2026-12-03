"""CLI: ``scraper doctor`` says what is permitted and what is left to spend."""

from __future__ import annotations

import pytest

from scraper import cli


def test_doctor_prints_grants_budget_and_allowlist(capsys):
    assert cli.main(["doctor"]) == 0
    out = capsys.readouterr().out
    assert "grant table" in out
    assert "unknown-site-class:page-confession-only" in out
    assert "enumeration" in out
    assert "budget state" in out
    assert "no spend recorded" in out
    assert "session health" in out
    assert "browser reader:" in out
    assert "no sessions imported" in out
    assert "targets.toml" in out
    for cls in ("loopback", "subscribed", "unknown"):
        assert cls in out


def test_doctor_report_is_the_same_text(capsys):
    cli.main(["doctor"])
    printed = capsys.readouterr().out
    assert printed.strip() == cli.doctor_report().strip()


def test_a_command_that_does_not_exist_exits_two():
    with pytest.raises(SystemExit) as exit_code:
        cli.main(["nope"])
    assert exit_code.value.code == 2


def test_no_command_exits_two():
    with pytest.raises(SystemExit) as exit_code:
        cli.main([])
    assert exit_code.value.code == 2
