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
