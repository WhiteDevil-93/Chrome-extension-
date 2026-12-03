"""Factories tests build their own fixtures from, inside the package.

These used to live in ``scraper/tests/conftest.py`` and be imported by bare name.
That does not survive a run from the repository root: this repo has one
``conftest.py`` per project, they all claim the same top-level module name, and
whichever is imported first owns ``sys.modules["conftest"]`` for the rest of the
session — so ``from conftest import make_targets`` can resolve to widepipe's
conftest and raise ImportError. Inside the package the name is unique and there
is no race to lose.
"""

from __future__ import annotations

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
