"""The widepipe seam: one dependency, bound by name, refused with a reason.

Without this file the scraper still imports widepipe — from four call sites that
each assume it exists, and with `dependencies = []` in its own pyproject. These
tests pin the three things that make the dependency real: it is declared, the
binding is in one place, and its absence is one classified refusal.
"""

from __future__ import annotations

import subprocess
import sys
import tomllib
from pathlib import Path

from scraper import toolkit
from scraper.core import targets as scope

PROJECT_ROOT = Path(toolkit.__file__).resolve().parent.parent

# Run in a fresh interpreter so the block cannot poison the suite's own sys.modules.
_HIDE_WIDEPIPE = """
import sys

class Block:
    def find_spec(self, name, path=None, target=None):
        if name == "widepipe" or name.startswith("widepipe."):
            raise ModuleNotFoundError("blocked by test: " + name)
        return None

sys.meta_path.insert(0, Block())

for module in ("scraper.toolkit", "scraper.core.targets"):
    try:
        __import__(module)
    except Exception as error:
        print(module, "->", type(error).__name__, error)
    else:
        print(module, "-> IMPORTED-WITHOUT-WIDEPIPE")
"""


def test_every_advertised_name_resolves():
    for name in toolkit.__all__:
        assert getattr(toolkit, name) is not None, name


def test_the_seam_binds_widepipes_own_objects_not_copies():
    from widepipe import _http
    from widepipe import manifest as w_manifest
    from widepipe import targets as w_targets

    assert toolkit.parse_manifest is w_manifest.parse_manifest
    assert toolkit.assert_allowed is w_targets.assert_allowed
    assert toolkit.redirect_allower is w_targets.redirect_allower
    assert toolkit.confined_request is _http.request


def test_scope_and_toolkit_are_the_same_allowlist():
    assert scope.assert_allowed is toolkit.assert_allowed
    assert scope.RedirectRefused is toolkit.RedirectRefused


def test_widepipe_is_a_declared_dependency():
    pyproject = tomllib.loads((PROJECT_ROOT / "pyproject.toml").read_text("utf-8"))
    declared = [str(item).lower() for item in pyproject["project"]["dependencies"]]
    assert any(item.startswith("widepipe") for item in declared), declared


def test_doctor_reports_the_bound_toolkit(capsys):
    from scraper import cli

    assert cli.main(["doctor"]) == 0
    out = capsys.readouterr().out
    assert "toolkit (widepipe)" in out
    assert "widepipe._http.request (redirect-confined)" in out
    assert "widepipe.manifest.parse_manifest" in out


def test_a_missing_widepipe_is_one_classified_refusal():
    """The refusal must be ToolkitMissing at every entry point, not a raw
    ModuleNotFoundError surfacing from whichever module loaded first."""
    run = subprocess.run(  # noqa: S603
        [sys.executable, "-c", _HIDE_WIDEPIPE],
        cwd=str(PROJECT_ROOT),
        capture_output=True,
        text=True,
        timeout=120,
    )
    lines = [line for line in run.stdout.splitlines() if line.strip()]
    assert len(lines) == 2, run.stdout + run.stderr
    for line in lines:
        assert "IMPORTED-WITHOUT-WIDEPIPE" not in line
        assert "ToolkitMissing" in line, line
        assert "widepipe is not installed" in line, line
