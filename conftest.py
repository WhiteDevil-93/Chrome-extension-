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
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent

for package_dir in ("widepipe", "scraper"):
    path = str(ROOT / package_dir)
    if path in sys.path:
        sys.path.remove(path)
    sys.path.insert(0, path)
