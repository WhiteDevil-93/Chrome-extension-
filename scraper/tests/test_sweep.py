"""The walk that ties enumeration together, and the order it obeys.

Every figure below comes from one address space: exemplars ``/media/100.mp4`` and
``/media/101.mp4`` give a numeric slot of width 3, whose 19 admitted neighbours
plus the two exemplars make a 21-URL walk in this exact order::

    100 101 099 102 098 103 097 104 096 105 095
    106 094 107 093 108 092 109 091 110 090

Seven of those files exist (``099``–``105``); everything else is a hard 404. The
discrimination tests for this module are the governor-bypass test (a sweep must
not get one request past a refused grant) and the resume test (the frontier of a
stopped sweep is its own skip list).
"""

from __future__ import annotations

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import BudgetExhausted, Governor, Policy
from scraper.core.logbook import Logbook
from scraper.core.robots import Robots
from scraper.core.state import State
from scraper.enumeration.grammar import infer_grammar
from scraper.enumeration.halt import (
    BUDGET_EXHAUSTED,
    CONSECUTIVE_VACANCY,
    RATE_LIMIT,
    ROBOTS_DISALLOW,
    HaltPolicy,
    last_stop,
)
from scraper.enumeration.prober import Prober
from scraper.enumeration.sweep import sweep
from scraper.testing import make_targets

EXEMPLARS = (100, 101)
ALIVE = tuple(range(99, 106))
WALK = (
    100, 101, 99, 102, 98, 103, 97, 104, 96, 105, 95,
    106, 94, 107, 93, 108, 92, 109, 91, 110, 90,
)


def path(n: int) -> str:
    return f"/media/{n:03d}.mp4"


def media_router() -> Router:
    routes = {
        path(n): Response(200, b"x" * (1000 + n), {"Content-Type": "video/mp4"})
        for n in ALIVE
    }
    return Router(routes=routes, catch_all=Response(404, b"gone"))


def disallowing_media(url: str, user_agent: str) -> tuple[int, str]:
    return 200, "User-agent: *\nDisallow: /media/\n"


def urls_of(server) -> list[str]:
    return [server.url_for(path(n)) for n in WALK]


def test_a_walk_halts_on_consecutive_vacancy_and_ledges_the_position(tmp_path) -> None:
    router = media_router()
    with serve(router) as server, State(tmp_path / "state.sqlite3") as state:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(targets=make_targets())

        outcome = sweep(grammar, prober=prober, halt=HaltPolicy(k=5), state=state)[0]

        assert outcome.probed == 15
        assert outcome.vacancies == 5
        assert len(outcome.alive) == 7
        assert set(outcome.alive) == {server.url_for(path(n)) for n in ALIVE}
        assert outcome.skipped == 0
        assert outcome.halted == CONSECUTIVE_VACANCY
        # Every probe is a HEAD that settles it: no ranged reads, nothing extra.
        assert router.count() == 15

        stop = last_stop(state, server.url.split("//", 1)[1])
        assert stop is not None
        assert stop["reason"] == CONSECUTIVE_VACANCY
        # The position is the first URL the walk never tried.
        assert stop["position"] == server.url_for(path(108))


def test_a_resumed_walk_skips_what_it_already_probed(tmp_path) -> None:
    router = media_router()
    state_path = tmp_path / "state.sqlite3"
    with serve(router) as server:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(targets=make_targets())

        with State(state_path) as state:
            first = sweep(grammar, prober=prober, halt=HaltPolicy(k=5), state=state)[0]
        assert first.probed == 15

        with State(state_path) as state:
            second = sweep(grammar, prober=prober, halt=HaltPolicy(k=5), state=state)[0]

        assert second.skipped == 15
        assert second.probed == 5
        assert second.vacancies == 5
        assert second.alive == ()
        assert second.halted == CONSECUTIVE_VACANCY
        assert router.count() == 20


def test_the_governor_cannot_be_bypassed(tmp_path) -> None:
    router = media_router()
    hostport = ""
    with serve(router) as server, State(tmp_path / "state.sqlite3") as state:
        hostport = server.url.split("//", 1)[1]
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(governor=Governor(Policy(probes_per_day=0)), targets=make_targets())

        with pytest.raises(BudgetExhausted) as raised:
            sweep(grammar, prober=prober, state=state)

        assert router.count() == 0
        assert raised.value.kind == "probe"
        stop = last_stop(state, hostport)
        assert stop is not None
        assert stop["reason"] == BUDGET_EXHAUSTED
        assert stop["probed"] == 0
        assert stop["position"] == server.url_for(path(100))


def test_a_budget_refusal_can_be_reported_instead_of_raised(tmp_path) -> None:
    router = media_router()
    with serve(router) as server, State(tmp_path / "state.sqlite3") as state:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(governor=Governor(Policy(probes_per_day=0)), targets=make_targets())

        outcome = sweep(
            grammar, prober=prober, state=state, propagate_budget=False
        )[0]

        assert outcome.halted == BUDGET_EXHAUSTED
        assert outcome.probed == 0
        assert router.count() == 0


def test_denied_hosts_are_skipped_not_probed() -> None:
    grammars = infer_grammar(
        [
            "https://elsewhere.example/media/100.mp4",
            "https://elsewhere.example/media/101.mp4",
        ]
    )
    prober = Prober(targets=make_targets())

    outcome = sweep(grammars, prober=prober)[0]

    assert outcome.probed == 0
    assert outcome.skipped == 21
    assert outcome.halted is None


def test_a_rate_limited_host_ends_the_walk() -> None:
    router = media_router()
    router.rate_limited = True
    with serve(router) as server:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(targets=make_targets())

        outcome = sweep(grammar, prober=prober, halt=HaltPolicy(k=5))[0]

        assert outcome.halted == RATE_LIMIT
        assert outcome.probed == 1
        assert router.count() == 1


def test_robots_disallow_ends_the_walk_before_the_first_probe() -> None:
    router = media_router()
    with serve(router) as server:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(targets=make_targets())
        halt = HaltPolicy(k=5, robots=Robots(fetch=disallowing_media))

        outcome = sweep(grammar, prober=prober, halt=halt)[0]

        assert outcome.halted == ROBOTS_DISALLOW
        assert outcome.probed == 0
        assert router.count() == 0


def test_the_logbook_records_every_probe_and_one_decision(tmp_path) -> None:
    router = media_router()
    logbook = Logbook()
    with serve(router) as server:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(targets=make_targets())

        sweep(grammar, prober=prober, halt=HaltPolicy(k=5), logbook=logbook)

        events = logbook.tail(100)
        probes = [event for event in events if event["kind"] == "probe"]
        decisions = [event for event in events if event["kind"] == "decision"]
        assert len(probes) == 15
        assert len(decisions) == 1
        assert decisions[0]["action"] == "enumerate"
        assert decisions[0]["reason"] == CONSECUTIVE_VACANCY


def test_a_walk_that_runs_out_of_urls_halts_for_no_reason(tmp_path) -> None:
    router = media_router()
    with serve(router) as server, State(tmp_path / "state.sqlite3") as state:
        grammar = infer_grammar([server.url_for(path(n)) for n in EXEMPLARS])[0]
        prober = Prober(targets=make_targets())

        outcome = sweep(
            grammar,
            prober=prober,
            halt=HaltPolicy(k=100),
            state=state,
            include_exemplars=False,
        )[0]

        assert outcome.probed == 19
        assert outcome.halted is None
        assert last_stop(state, server.url.split("//", 1)[1]) is None
