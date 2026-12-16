"""RT-WIDENESS: the pool width is an operator knob, not a source edit.

The operator asked to "test 2 then 4" against real queued URLs. The width was
a literal (MAX_WORKERS = 4), so every trial meant a source edit and a restart,
and the answer could not be measured in one sitting.
"""

from hub.app import _max_workers_from_env


def test_default_is_what_the_deployed_hub_ran_on(monkeypatch):
    monkeypatch.delenv("ABL_HUB_MAX_WORKERS", raising=False)
    assert _max_workers_from_env() == 4


def test_the_operator_value_wins(monkeypatch):
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "2")
    assert _max_workers_from_env() == 2


def test_whitespace_and_padding_are_tolerated(monkeypatch):
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "  6 ")
    assert _max_workers_from_env() == 6


def test_garbage_falls_back_rather_than_crash(monkeypatch):
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "four")
    assert _max_workers_from_env() == 4
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "")
    assert _max_workers_from_env() == 4
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "2.5")
    assert _max_workers_from_env() == 4


def test_the_width_is_clamped_to_one_box(monkeypatch):
    # Zero and negative would starve or explode the pump; 64 is a farm, and the
    # ration is one consumer machine.
    for raw, expected in (("0", 1), ("-3", 1), ("1", 1), ("8", 8), ("64", 8), ("99", 8)):
        monkeypatch.setenv("ABL_HUB_MAX_WORKERS", raw)
        assert _max_workers_from_env() == expected, raw


def test_a_caller_can_supply_its_own_default(monkeypatch):
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "nope")
    assert _max_workers_from_env(default=3) == 3


def test_the_configured_width_is_the_default(monkeypatch):
    """RT-WIDTHCFG: config.json's `maxWorkers` arrives as the caller's default."""
    monkeypatch.delenv("ABL_HUB_MAX_WORKERS", raising=False)
    assert _max_workers_from_env(3) == 3


def test_the_env_still_overrides_the_configured_width(monkeypatch):
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "5")
    assert _max_workers_from_env(3) == 5
