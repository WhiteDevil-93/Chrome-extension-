"""Stopping rules.

The discrimination tests for this module: the four stop reasons are evaluated in
politeness order, so a budget refusal or a 429 outranks a vacancy count and
``robots-disallow`` outranks a vacancy count but loses to both of them; and a
policy built without a ``Robots`` reader is not secretly bound by rules nobody
fetched. Without this module a sweep either never stops or stops for a reason it
invented, and leaves no ledger row to resume from.
"""

from __future__ import annotations

from scraper.core.robots import Robots
from scraper.core.state import State
from scraper.enumeration.halt import (
    BUDGET_EXHAUSTED,
    CONSECUTIVE_VACANCY,
    HALT_REASONS,
    RATE_LIMIT,
    ROBOTS_DISALLOW,
    HaltPolicy,
    Progress,
    last_stop,
    ledger_key,
    remember,
    resume_position,
)

MEDIA = "http://127.0.0.1:9/media/100.mp4"
PUBLIC = "http://127.0.0.1:9/public/100.mp4"


def disallowing_media(url: str, user_agent: str) -> tuple[int, str]:
    return 200, "User-agent: *\nDisallow: /media/\n"


def test_there_are_exactly_four_stop_reasons() -> None:
    assert set(HALT_REASONS) == {
        CONSECUTIVE_VACANCY,
        BUDGET_EXHAUSTED,
        ROBOTS_DISALLOW,
        RATE_LIMIT,
    }
    assert len(HALT_REASONS) == 4


def test_budget_refusal_outranks_the_vacancy_count() -> None:
    policy = HaltPolicy(k=10)
    progress = Progress(budget_exhausted=True, vacancies=3)
    assert policy.should_stop(progress, MEDIA) == BUDGET_EXHAUSTED


def test_rate_limit_outranks_vacancy_and_robots() -> None:
    policy = HaltPolicy(k=3, robots=Robots(fetch=disallowing_media))
    progress = Progress(rate_limited=True, vacancies=3)
    assert policy.should_stop(progress, MEDIA) == RATE_LIMIT


def test_robots_are_consulted_per_url_and_outrank_vacancy() -> None:
    policy = HaltPolicy(k=1, robots=Robots(fetch=disallowing_media))
    assert policy.should_stop(Progress(), MEDIA) == ROBOTS_DISALLOW
    assert policy.should_stop(Progress(), PUBLIC) is None
    assert policy.should_stop(Progress(vacancies=1), PUBLIC) == CONSECUTIVE_VACANCY


def test_a_policy_without_robots_is_not_secretly_bound_by_them() -> None:
    policy = HaltPolicy(k=5)
    assert policy.robots is None
    assert policy.should_stop(Progress(), MEDIA) is None


def test_k_is_clamped_to_at_least_one() -> None:
    policy = HaltPolicy(k=0)
    assert policy.k == 1
    assert policy.should_stop(Progress(vacancies=1)) == CONSECUTIVE_VACANCY
    assert policy.should_stop(Progress(vacancies=0)) is None


def test_the_ledger_round_trips_a_stop_point(tmp_path) -> None:
    with State(tmp_path / "state.sqlite3") as state:
        assert last_stop(state, "127.0.0.1:8000") is None
        assert resume_position(state, "127.0.0.1:8000") is None

        entry = remember(
            state,
            "127.0.0.1:8000",
            CONSECUTIVE_VACANCY,
            position=MEDIA,
            probed=15,
            alive=7,
        )
        assert entry == {
            "reason": CONSECUTIVE_VACANCY,
            "position": MEDIA,
            "probed": 15,
            "alive": 7,
        }

        stored = last_stop(state, "127.0.0.1:8000")
        assert stored is not None
        assert stored["reason"] == CONSECUTIVE_VACANCY
        assert stored["probed"] == 15
        assert stored["alive"] == 7
        assert resume_position(state, "127.0.0.1:8000") == MEDIA


def test_ledger_keys_are_lowercased_under_one_prefix() -> None:
    assert ledger_key("127.0.0.1:8000") == "halt:127.0.0.1:8000"
    assert ledger_key("Host.Test") == "halt:host.test"


def test_remember_still_describes_the_stop_without_a_ledger() -> None:
    entry = remember(None, "h.test", RATE_LIMIT, position=MEDIA, probed=1, alive=0)
    assert entry["reason"] == RATE_LIMIT
    assert entry["position"] == MEDIA


def test_a_junk_ledger_row_is_not_reported_as_a_stop(tmp_path) -> None:
    with State(tmp_path / "state.sqlite3") as state:
        state.kv_set(ledger_key("h.test"), "junk")
        assert last_stop(state, "h.test") is None
        assert resume_position(state, "h.test") is None
