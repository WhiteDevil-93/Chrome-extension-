"""CLI: ``scraper doctor`` says what is permitted, left to spend, and last stopped."""

from __future__ import annotations

import pytest

from scraper import cli
from scraper.core.state import State
from scraper.enumeration.halt import CONSECUTIVE_VACANCY, remember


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
    assert "last run" in out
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


def test_doctor_reports_a_missing_state_file_without_creating_it(tmp_path, monkeypatch):
    path = tmp_path / "state.sqlite3"
    monkeypatch.setenv("SCRAPER_STATE", str(path))
    out = cli.doctor_report()
    assert "last run" in out
    assert f"no state file at {path}" in out
    assert not path.exists()


def test_doctor_prints_where_the_last_sweep_stopped(tmp_path, monkeypatch):
    path = tmp_path / "state.sqlite3"
    monkeypatch.setenv("SCRAPER_STATE", str(path))
    with State(path) as state:
        remember(
            state,
            "media.test",
            CONSECUTIVE_VACANCY,
            position="https://media.test/v/108.mp4",
            probed=15,
            alive=7,
        )

    out = cli.doctor_report()

    assert "halt:media.test  consecutive-vacancy at https://media.test/v/108.mp4" in out


def test_a_state_file_with_no_halts_says_so(tmp_path, monkeypatch):
    path = tmp_path / "state.sqlite3"
    monkeypatch.setenv("SCRAPER_STATE", str(path))
    State(path).close()
    out = cli.doctor_report()
    assert "last run" in out
    assert "no halts recorded" in out
