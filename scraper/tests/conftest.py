"""Shared fixtures. Every server here is loopback; nothing in this suite may
touch a third-party host, and the allowlist fixture below is what makes an
out-of-scope host testable without dialling it."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

PKG_ROOT = Path(__file__).resolve().parent.parent
# Front-of-path, not merely present: a presence test is satisfied by any earlier
# entry that happens to list the same directory, and the entry that wins is the one
# that decides which module a bare name resolves to. This has to run before the
# import below: started as `pytest scraper/tests/...` from the repo root, the root
# dir is on the path ahead of the package, and `scraper` then binds to the plain
# directory, whose `scraper.testing` does not exist.
if str(PKG_ROOT) in sys.path:
    sys.path.remove(str(PKG_ROOT))
sys.path.insert(0, str(PKG_ROOT))

# The same shadowing bites the sibling package, and this suite cannot lean on
# the repo-root conftest for it: started as `pytest scraper/tests/...`, pytest
# takes scraper/'s own ini options as the rootdir and the root conftest never
# loads. The repo root then lists `widepipe/` — a directory with no __init__ —
# and under PEP 420 that namespace portion is returned by the path finder
# before the editable install's meta-path finder is ever consulted, so
# `scraper doctor` reports a widepipe that does not exist (version unknown,
# file None) and the README's doctor sample goes red for environmental reasons
# only. Put the package-holding directory ahead of everything, same spirit as
# the pin above.
for _cand in (PKG_ROOT.parent / "widepipe",):
    if (_cand / "widepipe" / "__init__.py").exists():
        _pinned = str(_cand)
        if _pinned in sys.path:
            sys.path.remove(_pinned)
        sys.path.insert(0, _pinned)
        break
else:
    for _entry in list(sys.path):
        if _entry and (Path(_entry) / "widepipe" / "__init__.py").exists():
            _pinned = str(Path(_entry))
            if _pinned in sys.path:
                sys.path.remove(_pinned)
            sys.path.insert(0, _pinned)
            break

from scraper.testing import DEV_OPTIN, make_targets  # noqa: E402

__all__ = ["DEV_OPTIN", "make_targets"]


@pytest.fixture
def targets_cfg() -> dict:
    return make_targets()


@pytest.fixture
def subscribed_cfg(monkeypatch) -> dict:
    """Allowlist plus the opt-in flag, so dev hosts classify as SUBSCRIBED."""
    monkeypatch.setenv(DEV_OPTIN, "1")
    return make_targets()


@pytest.fixture
def clock():
    """A clock a test can advance, with the current time callable."""

    class FakeClock:
        def __init__(self) -> None:
            self.now = 1_000.0

        def __call__(self) -> float:
            return self.now

        def advance(self, seconds: float) -> None:
            self.now += seconds

    return FakeClock()
