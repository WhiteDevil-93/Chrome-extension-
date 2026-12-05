"""Sweep: walk a grammar's neighbourhood and stop with a named reason.

This is where the enumeration modules meet, and the ordering rules are the
point of it. The halt policy is consulted *before* the first probe and before
every probe after that, so a disallowed path or an empty budget costs zero
requests rather than one optimistic extra. A refusal from the governor is
recorded in the ledger before it propagates, so even a sweep that dies loudly
leaves a resume position behind.

Visited URLs are skipped rather than re-probed, which is what makes a resumed
sweep cheap: the frontier of a stopped sweep is its own skip list. The price of
that is that a URL which was alive once is never re-checked here — freshness is
a question for a re-harvest, not for enumeration.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from ..core.budget import BudgetExhausted
from ..core.logbook import Logbook
from ..core.state import State
from ..core.targets import TargetDenied
from .candidates import DAY_WINDOW, MAX_NEIGHBORS, generate
from .grammar import Grammar
from .halt import (
    BUDGET_EXHAUSTED,
    HaltPolicy,
    Progress,
)
from .halt import (
    remember as halt_remember,
)
from .prober import RATE_LIMITED, Prober

# M-52: per-run candidate ceiling for one grammar walk.
MAX_CANDIDATES_PER_RUN = 500

__all__ = ["Outcome", "sweep"]


@dataclass(frozen=True)
class Outcome:
    """What one grammar's walk did, and the reason it ended."""

    origin: str
    halted: str | None
    probed: int
    vacancies: int
    alive: tuple[str, ...]
    skipped: int


def sweep(
    grammars: Grammar | Iterable[Grammar],
    *,
    prober: Prober,
    halt: HaltPolicy | None = None,
    state: State | None = None,
    logbook: Logbook | None = None,
    max_neighbors: int = MAX_NEIGHBORS,
    day_window: int = DAY_WINDOW,
    include_exemplars: bool = True,
    propagate_budget: bool = True,
) -> list[Outcome]:
    """Enumerate each grammar until :mod:`~scraper.enumeration.halt` says stop.

    ``halt`` defaults to a policy with no robots reader: the four stop reasons
    are still all in force, but a caller that has not fetched the site's rules
    is not silently bound by a fetch it did not ask for. ``propagate_budget``
    keeps a governor refusal the exception it is; turn it off to get an
    ``Outcome`` reporting the stop instead of raising through the caller.
    """
    policy = halt if halt is not None else HaltPolicy()
    if isinstance(grammars, Grammar):
        every: list[Grammar] = [grammars]
    else:
        every = list(grammars)
    return [
        _walk(
            grammar,
            prober=prober,
            policy=policy,
            state=state,
            logbook=logbook,
            max_neighbors=max_neighbors,
            day_window=day_window,
            include_exemplars=include_exemplars,
            propagate_budget=propagate_budget,
        )
        for grammar in every
    ]


def _walk(
    grammar: Grammar,
    *,
    prober: Prober,
    policy: HaltPolicy,
    state: State | None,
    logbook: Logbook | None,
    max_neighbors: int,
    day_window: int,
    include_exemplars: bool,
    propagate_budget: bool,
) -> Outcome:
    urls = _walk_order(grammar, include_exemplars, max_neighbors, day_window)
    # M-52: a run's candidate ceiling. _walk_order is bounded by the grammar's
    # neighbor count, but a rich grammar over a big host is still unbounded
    # work; the ceiling names the stop in the book instead of letting the run
    # discover it at three in the morning.
    if len(urls) > MAX_CANDIDATES_PER_RUN:
        if logbook is not None:
            logbook.event(
                "candidates-capped",
                kept=MAX_CANDIDATES_PER_RUN,
                dropped=len(urls) - MAX_CANDIDATES_PER_RUN,
            )
        urls = urls[:MAX_CANDIDATES_PER_RUN]
    progress = Progress()
    halted: str | None = None
    skipped = 0
    for url in urls:
        progress.position = url
        reason = policy.should_stop(progress, url)
        if reason is not None:
            halted = reason
            break
        if state is not None and state.is_visited(url):
            skipped += 1
            continue
        try:
            result = prober.probe(url)
        except BudgetExhausted:
            progress.budget_exhausted = True
            _settle(grammar, progress, BUDGET_EXHAUSTED, state, logbook)
            if propagate_budget:
                raise
            halted = BUDGET_EXHAUSTED
            break
        except TargetDenied:
            skipped += 1
            if logbook is not None:
                logbook.event("probe-skipped", url=url, strategy="target-denied")
            continue
        progress.probed += 1
        if state is not None:
            state.mark_visited(url, kind=result.strategy)
        if logbook is not None:
            logbook.event(
                "probe",
                host=grammar.host,
                url=url,
                alive=result.alive,
                size=result.size,
                strategy=result.strategy,
                soft404=result.soft404,
            )
        if result.strategy == RATE_LIMITED:
            progress.rate_limited = True
            progress.retry_after = result.retry_after
        if result.alive:
            progress.alive.append(url)
            progress.vacancies = 0
        else:
            progress.vacancies += 1
    if halted is None:
        halted = policy.should_stop(progress, progress.position)
    _settle(grammar, progress, halted, state, logbook)
    return Outcome(
        origin=grammar.origin,
        halted=halted,
        probed=progress.probed,
        vacancies=progress.vacancies,
        alive=tuple(progress.alive),
        skipped=skipped,
    )


def _settle(
    grammar: Grammar,
    progress: Progress,
    reason: str | None,
    state: State | None,
    logbook: Logbook | None,
) -> None:
    """Record the stop point. A sweep that ran out of URLs halts for no reason."""
    if reason is None:
        return
    halt_remember(
        state,
        grammar.host,
        reason,
        position=progress.position,
        probed=progress.probed,
        alive=len(progress.alive),
    )
    if logbook is not None:
        logbook.decide(
            "enumerate",
            None,
            reason=reason,
            host=grammar.host,
            position=progress.position or "",
            probed=progress.probed,
            alive=len(progress.alive),
        )


def _walk_order(
    grammar: Grammar,
    include_exemplars: bool,
    max_neighbors: int,
    day_window: int,
) -> list[str]:
    """Known URLs first, then this grammar's candidates, deduped, order kept."""
    urls: list[str] = []
    seen: set[str] = set()

    def add(url: str) -> None:
        if url not in seen:
            seen.add(url)
            urls.append(url)

    if include_exemplars:
        for url in grammar.exemplars:
            add(url)
    for candidate in generate(grammar, max_neighbors=max_neighbors, day_window=day_window):
        add(candidate.url)
    return urls
