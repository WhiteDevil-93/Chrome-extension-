"""Repo-root test bootstrap: stop the project directories from shadowing the
packages they contain.

``widepipe/`` and ``scraper/`` are directories that each hold a package of the
same name, so a run started here sees the plain directory (no ``__init__.py``) as a
namespace package: ``import widepipe`` then has no location and every name inside it
raises ImportError. Whichever suite imports it first writes that broken module into
``sys.modules``, and no later ``sys.path`` fix can undo it — which is why the failure
moved between suites depending on what ran first. Putting the package-holding
directories ahead of the working directory settles it once, before any suite's
conftest runs.

Only runs started from the repo root are affected: each project's own suite starts
inside the directory that already resolves it correctly.

The root is also the directory Chrome loads unpacked, and Chrome reserves every
top-level name that starts with ``_``. This file's own bytecode cache therefore
creates ``__pycache__/`` next to it and the next Reload fails with "Cannot load
extension with file or directory name __pycache__". Nested caches (``scripts/``,
``native-host/``) are not scanned and are left alone; only the root copy is pruned
at session end.
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent

for package_dir in ("widepipe", "scraper"):
    path = str(ROOT / package_dir)
    if path in sys.path:
        sys.path.remove(path)
    sys.path.insert(0, path)


def _prune_root_pycache():
    for cache in ROOT.glob("__pycache__"):
        shutil.rmtree(cache, ignore_errors=True)


def pytest_sessionstart(session):
    _prune_root_pycache()


def pytest_sessionfinish(session, exitstatus):
    _prune_root_pycache()
