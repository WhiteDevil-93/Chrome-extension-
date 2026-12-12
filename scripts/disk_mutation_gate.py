#!/usr/bin/env python3
"""Control-gated mutation checks for hub disk and chunk-index regressions."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TESTS = [
    "tests/test_disk_names.py",
    "tests/test_reserved_names.py",
    "tests/test_hardening.py::test_a_negative_chunk_index_is_a_client_error_not_a_500",
    "tests/test_events_ticket.py::test_events_ticket_is_single_use",
    "tests/test_lane3_widepipe.py::test_audio_key_a_manifest_kid_no_key_covers_is_a_named_mismatch",
]
MUTATIONS = [
    (
        "sanitize-parent-markers",
        "hub/disk.py",
        'cleaned = cleaned.replace("..", "_")',
        "cleaned = cleaned",
        ["tests/test_disk_names.py"],
    ),
    (
        "reserved-device-name",
        "hub/disk.py",
        "if not ext and base.upper() in _RESERVED_STEMS:",
        "if False and base.upper() in _RESERVED_STEMS:",
        ["tests/test_reserved_names.py"],
    ),
    (
        "ticket-consumption",
        "hub/app.py",
        "exp = _tickets.pop(ticket, None)",
        "exp = _tickets.get(ticket, None)",
        ["tests/test_events_ticket.py::test_events_ticket_is_single_use"],
    ),
    (
        "receipt-kid-mismatch",
        "hub/lanes/lane3_widepipe.py",
        "    if kid in by_kid:",
        "    if True:",
        ["tests/test_lane3_widepipe.py::test_audio_key_a_manifest_kid_no_key_covers_is_a_named_mismatch"],
    ),
    (
        "negative-chunk-index",
        "hub/app.py",
        "if index < 0:",
        "if index < -1:",
        ["tests/test_hardening.py::test_a_negative_chunk_index_is_a_client_error_not_a_500"],
    ),
]


def copy_hub(destination: Path) -> Path:
    target = destination / "hub"
    shutil.copytree(ROOT / "hub" / "hub", target / "hub")
    shutil.copytree(ROOT / "hub" / "tests", target / "tests")
    shutil.copy2(ROOT / "hub" / "pyproject.toml", target / "pyproject.toml")
    return target


def run_tests(hub_dir: Path, tests: list[str]) -> subprocess.CompletedProcess:
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    return subprocess.run(
        [sys.executable, "-m", "pytest", *tests, "-q"],
        cwd=hub_dir,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=120,
        check=False,
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mutate", action="store_true",
                        help="after the control passes, require each isolated mutant to fail")
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(prefix="abl-disk-gate-") as temporary:
        root = Path(temporary)
        control_dir = copy_hub(root / "control")
        control = run_tests(control_dir, TESTS)
        if control.returncode == 0:
            print("CONTROL PASS: disk regression tests pass on an untouched copy")
        else:
            print("CONTROL FAIL: repair the baseline before evaluating mutants")
            print(control.stdout)
            return 1
        if not args.mutate:
            print("Control only; rerun with --mutate to require every mutant to be killed")
            return 0

        for name, relative, original, replacement, tests in MUTATIONS:
            case_dir = copy_hub(root / name)
            target = case_dir / relative
            source = target.read_text(encoding="utf-8")
            if source.count(original) != 1:
                print(f"MUTATION ERROR {name}: mutation point is missing or ambiguous")
                return 1
            target.write_text(source.replace(original, replacement), encoding="utf-8")
            result = run_tests(case_dir, tests)
            if result.returncode == 0:
                print(f"SURVIVING MUTANT {name}: the focused tests still passed")
                return 1
            print(f"MUTATION KILLED {name}")

    print(f"DISK MUTATION GATE PASS: control passed and all {len(MUTATIONS)} mutants were killed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
