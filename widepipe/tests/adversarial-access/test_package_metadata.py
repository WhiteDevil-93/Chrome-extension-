"""The package says one version, everywhere it is written down.

`__version__` in the module is what `scraper doctor` prints (toolkit.py reads the
attribute, not the installed metadata), so when pyproject.toml was bumped to 0.2.1
and the module stayed on 0.2.0 the drift was user-visible: the doctor reported a
release that was not the one loaded. This is the cheap guard against a repeat.
"""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

import widepipe

PYPROJECT = Path(widepipe.__file__).resolve().parent.parent / "pyproject.toml"


def test_the_module_version_matches_the_packaging_file():
    declared = tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))["project"]["version"]
    assert widepipe.__version__ == declared, (
        f"widepipe/__init__.py says {widepipe.__version__}, "
        f"{PYPROJECT.name} says {declared}"
    )


def test_the_version_is_a_release_number_and_not_a_placeholder():
    # A drift guard only helps if both sides are real versions.
    assert re.fullmatch(r"\d+\.\d+\.\d+", widepipe.__version__), widepipe.__version__
