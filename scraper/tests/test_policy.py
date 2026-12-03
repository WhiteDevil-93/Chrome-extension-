"""Policy: technique grants per site class, with a reason on every answer."""

from __future__ import annotations

from scraper.core import policy
from scraper.core.logbook import REASON_RE


def test_unknown_class_may_only_read_the_page_it_has(targets_cfg):
    url = "https://third-party.example/gallery"
    for technique in policy.PAGE_TECHNIQUES:
        decision = policy.decide(url, technique, targets_cfg)
        assert decision.allowed, technique
        assert decision.reason == "unknown-site-class:page-confession-only"
    # The discrimination test for this module: bulk enumeration of an unknown
    # host is refused. Delete the UNKNOWN row's narrow grant and this fails.
    for technique in policy.NAV_TECHNIQUES + policy.BULK_TECHNIQUES + policy.SESSION_TECHNIQUES:
        decision = policy.decide(url, technique, targets_cfg)
        assert not decision.allowed, technique
        assert decision.reason == f"not-granted-for-{policy.UNKNOWN}"


def test_typo_technique_is_refused_not_granted(targets_cfg):
    decision = policy.decide("http://127.0.0.1:9/a", "dom_digg", targets_cfg)
    assert decision.allowed is False
    assert decision.reason == "unknown-technique"
    assert policy.is_technique("dom_dig") is True
    assert policy.is_technique("teleport") is False


def test_loopback_fixture_gets_everything():
    for technique in policy.TECHNIQUES:
        decision = policy.decide("http://127.0.0.1:9/a", technique, make_loopback_cfg())
        assert decision.allowed, technique
        assert decision.reason == "fixture-origin"


def test_subscribed_grants_bulk_but_not_viewer_emulation(subscribed_cfg):
    url = "https://media.test/v/1"
    assert policy.decide(url, "enumeration", subscribed_cfg).allowed is True
    assert policy.decide(url, "api_reflector", subscribed_cfg).allowed is True
    assert policy.decide(url, "viewer_emulation", subscribed_cfg).allowed is False
    assert policy.decide(url, "dom_dig", subscribed_cfg).allowed is True


def test_grant_table_rows_all_carry_reason_codes():
    table = policy.grant_table()
    assert set(table) == {policy.LOOPBACK, policy.SUBSCRIBED, policy.UNKNOWN}
    for cls, row in table.items():
        assert REASON_RE.match(row["reason"]), cls
        assert set(row["allowed"]) <= set(policy.TECHNIQUES), cls
    assert set(table[policy.UNKNOWN]["allowed"]) == set(policy.PAGE_TECHNIQUES)


def test_grants_for_unknown_class_name_falls_back():
    assert policy.grants_for("not-a-class") == policy.PAGE_TECHNIQUES


def test_permitted_names_filters_caller_choices():
    choices = ["dom_dig", "enumeration", "scroll_driver"]
    assert policy.permitted_names(policy.UNKNOWN, choices) == ("dom_dig",)
    assert set(policy.permitted_names(policy.LOOPBACK, choices)) == set(choices)


def make_loopback_cfg() -> dict:
    from scraper.testing import make_targets

    return make_targets()
