"""Scope: allowlist gate, site classification, hide-don't-warn."""

from __future__ import annotations

import pytest

from scraper.core import targets as T
from scraper.testing import DEV_OPTIN, make_targets


def test_loopback_passes_and_classifies(targets_cfg):
    assert T.guard("http://127.0.0.1:9001/a/b?sig=x", targets_cfg) == "http://127.0.0.1:9001"
    assert T.site_class("http://127.0.0.1:9001/a", targets_cfg) == T.LOOPBACK
    assert T.visible("http://localhost:9/x", targets_cfg) is True


def test_out_of_scope_is_denied_and_hidden(targets_cfg):
    url = "https://third-party.example/v/1.mp4"
    with pytest.raises(T.TargetDenied):
        T.guard(url, targets_cfg)
    # The discrimination test for this module: an affordance for a host the user
    # cannot use is hidden, not shown-and-warned.
    assert T.visible(url, targets_cfg) is False
    assert T.site_class(url, targets_cfg) == T.UNKNOWN


def test_deny_outranks_loopback():
    cfg = make_targets(deny=("127.0.0.1",))
    assert T.visible("http://127.0.0.1:1/", cfg) is False
    with pytest.raises(T.TargetDenied):
        T.guard("http://127.0.0.1:1/", cfg)


def test_dev_host_without_optin_is_refused(targets_cfg, monkeypatch):
    monkeypatch.delenv(DEV_OPTIN, raising=False)
    # Allowlisted in config, but the opt-in flag is unset: still refused.
    assert T.visible("https://media.test/v/1", targets_cfg) is False
    assert T.site_class("https://media.test/v/1", targets_cfg) == T.UNKNOWN


def test_dev_host_with_optin_is_subscribed(subscribed_cfg):
    assert T.visible("https://media.test/v/1", subscribed_cfg) is True
    assert T.site_class("https://media.test/v/1", subscribed_cfg) == T.SUBSCRIBED


def test_non_http_scheme_denied(targets_cfg):
    with pytest.raises(T.TargetDenied):
        T.guard("file:///etc/passwd", targets_cfg)
    with pytest.raises(T.TargetDenied):
        T.guard("not a url", targets_cfg)


def test_auth_requirement_fails_closed(subscribed_cfg):
    assert T.auth_required("https://anywhere.example/x", subscribed_cfg) is True
    assert T.auth_required("https://media.test/x", subscribed_cfg) is True
    waiver = make_targets(no_auth_hosts=("media.test",))
    assert T.auth_required("https://media.test/x", waiver) is False


def test_redaction_keeps_path_drops_query():
    assert T.redact_target("https://cdn.test/a/b.mp4?Policy=deadbeef&sig=secret") == (
        "https://cdn.test/a/b.mp4"
    )


def test_session_required_is_a_target_denial():
    assert issubclass(T.SessionRequired, T.TargetDenied)
    with pytest.raises(T.TargetDenied):
        raise T.SessionRequired("needs a session")


def test_allowlist_path_is_the_repo_file():
    assert str(T.allowlist_path()).endswith("targets.toml")
