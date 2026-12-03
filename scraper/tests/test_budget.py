"""Governor: hard stops before sending, rolling windows, per-host overrides."""

from __future__ import annotations

import pytest

from scraper.core.budget import BYTES, PAGE, PROBE, BudgetExhausted, Governor, Policy


def test_probe_budget_hard_stops_at_the_limit():
    governor = Governor(Policy(pages_per_min=100, probes_per_day=3))
    sent = 0
    for _ in range(3):
        governor.acquire("cdn.test", PROBE)
        sent += 1
    with pytest.raises(BudgetExhausted) as refused:
        governor.acquire("cdn.test", PROBE)
        sent += 1  # unreachable: the raise is what makes this a hard stop
    assert sent == 3
    assert refused.value.host == "cdn.test"
    assert refused.value.kind == PROBE
    assert refused.value.limit == 3


def test_zero_limit_disables_a_kind_outright():
    governor = Governor(Policy(probes_per_day=0))
    with pytest.raises(BudgetExhausted):
        governor.acquire("cdn.test", PROBE)


def test_cost_is_charged_not_counted():
    governor = Governor(Policy(bytes_per_day=1000))
    governor.acquire("cdn.test", BYTES, cost=600)
    with pytest.raises(BudgetExhausted):
        governor.acquire("cdn.test", BYTES, cost=600)
    governor.acquire("cdn.test", BYTES, cost=400)
    assert governor.used("cdn.test", BYTES) == 1000


def test_windows_roll_with_the_clock(clock):
    governor = Governor(Policy(pages_per_min=2), clock=clock)
    governor.acquire("a.test", PAGE)
    governor.acquire("a.test", PAGE)
    with pytest.raises(BudgetExhausted):
        governor.acquire("a.test", PAGE)
    clock.advance(30)
    with pytest.raises(BudgetExhausted):
        governor.acquire("a.test", PAGE)
    clock.advance(31)
    governor.acquire("a.test", PAGE)  # the first spend has aged out of the minute
    assert governor.used("a.test", PAGE) == 1


def test_budgets_are_per_host():
    governor = Governor(Policy(pages_per_min=1))
    governor.acquire("a.test", PAGE)
    governor.acquire("b.test", PAGE)
    with pytest.raises(BudgetExhausted):
        governor.acquire("a.test", PAGE)


def test_per_host_override_relaxes_one_host_only():
    governor = Governor(
        Policy(probes_per_day=1),
        overrides={"fixture.test": Policy(probes_per_day=5)},
    )
    governor.acquire("fixture.test", PROBE)
    governor.acquire("fixture.test", PROBE)
    governor.acquire("other.test", PROBE)
    with pytest.raises(BudgetExhausted):
        governor.acquire("other.test", PROBE)
    assert governor.policy_for("FIXTURE.TEST").probes_per_day == 5


def test_remaining_and_state_report_what_is_left():
    governor = Governor(Policy(pages_per_min=5, probes_per_day=10, bytes_per_day=100))
    governor.acquire("a.test", PAGE)
    governor.acquire("a.test", BYTES, cost=25)
    left = governor.remaining("a.test")
    assert left == {PAGE: 4, PROBE: 10, BYTES: 75}
    assert governor.hosts() == ["a.test"]
    assert governor.state()["a.test"][BYTES] == 75


def test_bad_kind_and_bad_cost_are_programmer_errors():
    governor = Governor()
    with pytest.raises(ValueError):
        governor.acquire("a.test", "favour")
    with pytest.raises(ValueError):
        governor.acquire("a.test", PAGE, cost=0)
    with pytest.raises(ValueError):
        Policy().limit_for("favour")


def test_spend_below_the_limit_is_never_trimmed_early():
    governor = Governor(Policy(pages_per_min=3), clock=lambda: 500.0)
    governor.acquire("a.test", PAGE)
    assert governor.used("a.test", PAGE) == 1
