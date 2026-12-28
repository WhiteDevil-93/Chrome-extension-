"""CLI: ``scraper doctor`` says what is permitted, left to spend, and last stopped."""

from __future__ import annotations

from pathlib import Path

import pytest
from _servers import Response, Router, serve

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


def test_the_root_parser_still_hands_back_every_verb():
    """Every verb parses, from a shared flag on one subcommand's leaves.

    A loop that rebound the parser local while adding ``--index`` left the root
    parser behind, which silently unhooked ``doctor`` while ``dedup`` worked. One
    verb would have caught it; the list means the next one cannot hide.
    """
    parser = cli.build_parser()
    assert parser.prog == "scraper"
    for argv in (
        ["doctor"],
        ["run", "http://127.0.0.1:8099/watch"],
        ["dedup", "list"],
        ["dedup", "remember", "http://127.0.0.1:8099/media/a.mp4", "--size", "1"],
        ["dedup", "forget", "http://127.0.0.1:8099/media/a.mp4"],
    ):
        assert parser.parse_args(argv) is not None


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


# -- scraper run ------------------------------------------------------------


def _gallery_page() -> Response:
    return Response(
        200,
        b'<html><body><video src="/media/a.mp4"></video></body></html>',
        {"Content-Type": "text/html; charset=utf-8"},
    )


def test_run_emits_the_manifest_pair_the_pipeline_reads(tmp_path, monkeypatch, capsys):
    """The whole product in one command: a seed in, a widepipe manifest out.

    Without ``run`` the loop is only reachable from Python; this is the test that
    the door, the writer, and the exit code are wired to each other.
    """
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "state.sqlite3"))
    routes = {"/watch": _gallery_page()}
    with serve(Router(routes=routes)) as srv:
        seed = srv.url_for("/watch")
        media = srv.url_for("/media/a.mp4")
        code = cli.main(["run", seed, "--out", str(tmp_path / "out")])

    out = capsys.readouterr().out
    assert code == 0
    assert "halt      finished" in out
    assert "dom_dig" in out
    name = cli.default_name(seed)
    text = (tmp_path / "out" / f"{name}.m3u8").read_text(encoding="utf-8")
    assert media in text
    assert (tmp_path / "out" / f"{name}.sidecar.json").exists()


def test_run_on_a_host_nobody_listed_exits_nonzero_and_asks_for_nothing(
    tmp_path, monkeypatch, capsys
):
    """Fail-closed at the CLI, not just in the library: no file, no request, non-zero."""
    state_path = tmp_path / "state.sqlite3"
    monkeypatch.setenv("SCRAPER_STATE", str(state_path))

    code = cli.main(
        ["run", "https://host-the-operator-never-listed.example/watch", "--out",
         str(tmp_path / "out")]
    )

    out = capsys.readouterr().out
    assert code == 3
    assert "no media evidenced" in out
    assert "not-in-allowlist" in out
    assert not (tmp_path / "out").exists()


def test_run_resumes_from_the_state_file_unless_told_to_start_fresh(
    tmp_path, monkeypatch, capsys
):
    """Crash = pause, from the command line too: the second run reads nothing."""
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "state.sqlite3"))
    routes = {"/watch": _gallery_page()}
    with serve(Router(routes=routes)) as srv:
        seed = srv.url_for("/watch")
        out_dir = str(tmp_path / "out")
        assert cli.main(["run", seed, "--out", out_dir]) == 0
        capsys.readouterr()

        again = cli.main(["run", seed, "--out", out_dir])
        second = capsys.readouterr().out

        fresh = cli.main(["run", seed, "--out", out_dir, "--fresh"])
        capsys.readouterr()

        third = cli.main(["run", seed, "--out", out_dir])

    assert again == 3
    assert "pages     0 read" in second
    assert "seed already settled" in second
    # --fresh ignores the ledger, so the page is read again...
    assert fresh == 0
    # ...and the run after it settles against that same ledger again.
    assert third == 3
    assert srv.router.count("/watch") == 2


# -- the README's doctor sample is checked, not remembered -----------------


def _toolkit_block(text: str, repo: Path | None = None) -> str:
    """The ``toolkit (widepipe)`` block of a doctor report, verbatim.

    Path separators only are normalised to ``/``, and with `repo` given the
    checkout's own prefix becomes `<repo>`. The report prints whatever the host
    filesystem uses; the README documents one portable rendering, so both sides
    are brought to that rendering before they are compared. The separator pass
    has to come first or the prefix it is asked to hide no longer matches.
    """
    lines = text.splitlines()
    start = lines.index("toolkit (widepipe)")
    block = chr(10).join(line for line in lines[start:] if line.startswith("  "))
    block = block.replace("\\", "/")
    if repo is not None:
        block = block.replace(str(repo).replace("\\", "/"), "<repo>")
    return block


def test_the_readme_doctor_sample_is_the_real_toolkit_block():
    """The rendered sample in README.md is today's output, line for line.

    A path that no longer exists, a renamed redactor, or a version bump turns
    this red: the README cannot drift from the command it documents.
    """
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text(encoding="utf-8")
    repo = Path(__file__).resolve().parents[2]
    live = _toolkit_block(cli.doctor_report(), repo)
    assert live in readme
    assert "socks_route" in live


def test_the_readme_route_line_matches_doctor_in_both_route_states(monkeypatch):
    """Both halves of the documented route line are the command's own words."""
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text(encoding="utf-8")
    monkeypatch.delenv("WIDEPIPE_SOCKS_PROXY", raising=False)
    direct = _toolkit_block(cli.doctor_report())
    monkeypatch.setenv("WIDEPIPE_SOCKS_PROXY", "socks5h://127.0.0.1:9150")
    routed = _toolkit_block(cli.doctor_report())

    assert direct.count("socks_route") == routed.count("socks_route") == 1
    direct_line = next(ln for ln in direct.splitlines() if "socks_route" in ln)
    routed_line = next(ln for ln in routed.splitlines() if "socks_route" in ln)
    assert direct_line != routed_line
    assert direct_line in readme
    assert routed_line in readme



def test_doctor_labels_budget_as_process_local_not_durable():
    report = cli.doctor_report()
    assert "budget state (this process only; governor spend is not persisted)" in report
    assert "no spend recorded in this process" in report
