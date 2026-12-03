"""Shared fixtures. Every server here is loopback; nothing in this suite may
touch a third-party host, and the allowlist fixture below is what makes an
out-of-scope host testable without dialling it."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

PKG_ROOT = Path(__file__).resolve().parent.parent
if str(PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(PKG_ROOT))

DEV_OPTIN = "SCRAPER_TEST_DEV_OPTIN"


def make_targets(
    dev_hosts: tuple[str, ...] = ("media.test", "www.test"),
    no_auth_hosts: tuple[str, ...] = (),
    deny: tuple[str, ...] = (),
) -> dict:
    """An in-memory allowlist shaped like targets.toml, with a private opt-in var."""
    dev = []
    for host in dev_hosts:
        entry: dict[str, object] = {"host": host}
        if host in no_auth_hosts:
            entry["auth_required"] = False
        dev.append(entry)
    return {
        "version": 1,
        "allow": {"loopback": ["127.0.0.1", "localhost", "::1"], "dev_opt_in_env": DEV_OPTIN},
        "dev": dev,
        "deny": {"hosts": list(deny)},
        "auth": {"required": True},
    }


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
