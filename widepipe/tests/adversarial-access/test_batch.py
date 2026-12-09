"""Batch parsing, output naming, summary counting, and the run-jff exit gate."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from widepipe.batch import item_output, parse_batch, summarise

SERVICE = "https://example.test/vl.php?"
ROOT = Path(__file__).resolve().parents[2]


def test_parse_batch_skips_comments_and_builds_file_id_urls():
    items, skipped = parse_batch([
        "# a comment",
        "",
        "https://cdn.example.test/manifest.mpd",
        "file_id=abc123&t=token&s=sig",
        "bare-token",
    ], SERVICE)
    assert skipped == []
    assert [item.url for item in items] == [
        "https://cdn.example.test/manifest.mpd",
        "https://example.test/vl.php?file_id=abc123&t=token&s=sig&x=.mpd",
        "https://example.test/vl.php?file_id=bare-token&x=.mpd",
    ]
    assert [item.raw for item in items] == [
        "https://cdn.example.test/manifest.mpd",
        "file_id=abc123&t=token&s=sig",
        "bare-token",
    ]


def test_parse_batch_without_a_service_url_skips_tokens():
    items, skipped = parse_batch(["abc123", "https://cdn.example.test/m.mpd"])
    assert [item.url for item in items] == ["https://cdn.example.test/m.mpd"]
    assert skipped == [("abc123", "not a URL and no batch service URL")]


def test_item_output_is_indexed_beside_the_base():
    from pathlib import Path
    assert Path(item_output("media-out/run.mp4", 2)) == Path("media-out/run-002.mp4")
    assert Path(item_output("out", 1)) == Path("out-001.mp4")


def test_summary_counts_every_line():
    assert summarise(total=4, acquired=2, failed=1, skipped=1) == {
        "total": 4, "acquired": 2, "failed": 1, "skipped": 1, "ok": False}
    assert summarise(total=2, acquired=2, failed=0, skipped=0) == {
        "total": 2, "acquired": 2, "failed": 0, "skipped": 0, "ok": True}


def _run_jff_batch(tmp_path: Path, summary: dict, exit_code: int) -> int:
    """Drive the real run-jff.ps1 -Batch against a stub engine.

    The stub prints one item line plus the summary, then exits with
    ``exit_code``; the script's own exit code is what the test asserts.
    """
    stub_py = tmp_path / "stub_engine.py"
    stub_py.write_text(
        "import json, sys\n"
        "print(json.dumps({'ok': True, 'index': 1, 'item': 'x'}))\n"
        f"print({json.dumps(summary)!r})\n"
        f"sys.exit({exit_code})\n",
        encoding="utf-8")
    stub_cmd = tmp_path / "stub_engine.cmd"
    stub_cmd.write_text(
        f'@echo off\r\n"{sys.executable}" "{stub_py}" %*\r\n', encoding="ascii")
    batch_list = tmp_path / "list.txt"
    batch_list.write_text("file_id=demo-token\n", encoding="utf-8")
    proc = subprocess.run(
        ["pwsh", "-NoProfile", "-File", str(ROOT / "run-jff.ps1"),
         "-Batch", str(batch_list)],
        capture_output=True, text=True, timeout=120,
        env={**os.environ, "WIDEPIPE_PYTHON": str(stub_cmd)})
    assert proc.returncode in (0, 1), proc.stdout + proc.stderr
    return proc.returncode


@pytest.mark.skipif(shutil.which("pwsh") is None, reason="pwsh not installed")
@pytest.mark.skipif(not (ROOT / "targets.local.toml").is_file(),
                    reason="run-jff.ps1 requires the operator targets.local.toml")
def test_run_jff_batch_gates_its_exit_on_the_summary_ok(tmp_path):
    # A successful batch (CLI exit 0, summary ok) must exit 0 — a missing ok
    # field read as null and failed every successful run.
    assert _run_jff_batch(tmp_path, {
        "total": 1, "acquired": 1, "failed": 0, "skipped": 0, "ok": True}, 0) == 0
    # The gate still bites: ok false with CLI exit 0 is a failed batch.
    assert _run_jff_batch(tmp_path, {
        "total": 1, "acquired": 0, "failed": 1, "skipped": 0, "ok": False}, 0) == 1
