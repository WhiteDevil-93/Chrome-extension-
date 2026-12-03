"""Infinite scroll, driven to its idle point — no browser required.

An endless gallery answers a "load more" endpoint, and the only honest signal
that it has run out is that it stopped saying anything new. So this lane counts
**items, not pages**: rounds continue until ``idle_rounds`` consecutive rounds
add no item the walk has not already seen, then exit early. A feed that keeps
answering 200 with its own first page wrapped in fresh markup is over, not
merely patient — and a driver counting pages would fetch it until its own
counter ran out, paying for silence.

The browser stays operator-side (Group 6's ``viewer_emulation`` is the witness
lane that watches a real page make these calls). Here the cursor is either
injected — a feed keyed by an opaque cursor token needs its caller to say what
"more" means — or inferred from the feed's own pagination exemplars, and every
round is metered by the governor before it is sent.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlsplit

from ..core.budget import PAGE, BudgetExhausted, Governor
from ..core.logbook import Logbook
from ..core.targets import guard, visible
from ..detectors.base import require
from ..enumeration.halt import BUDGET_EXHAUSTED
from ._fetch import Fetch, PageResponse, page_get
from .link_graph import extract_links
from .pagination_solver import infer_grammar

__all__ = [
    "BUDGET_EXHAUSTED",
    "DEAD_END",
    "IDLE",
    "MAX_ROUNDS",
    "NO_CURSOR",
    "OFF_ALLOWLIST",
    "TECHNIQUE",
    "ScrollDriver",
    "ScrollOutcome",
    "ScrollRound",
]

TECHNIQUE = "scroll_driver"

# Stop reasons, and nothing else: a lane that can invent a reason can always
# talk itself out of stopping.
IDLE = "idle"
DEAD_END = "dead-end"
NO_CURSOR = "no-cursor"
MAX_ROUNDS = "max-rounds"
OFF_ALLOWLIST = "off-allowlist"

# How to read the items out of one round's body.
Witness = Callable[[str, str], list[str]]
# How to name the next round: (round index, url just read, body just read) -> url.
Cursor = Callable[[int, str, str], str | None]


@dataclass(frozen=True)
class ScrollRound:
    """One round of the feed: what was asked for, what came back, what was new."""

    index: int
    url: str
    status: int
    items: tuple[str, ...]
    fresh: int


@dataclass(frozen=True)
class ScrollOutcome:
    """The whole drive. ``items`` is deduplicated and in first-seen order."""

    rounds: tuple[ScrollRound, ...]
    items: tuple[str, ...]
    halted: str | None
    budget_exhausted: bool = False


class ScrollDriver:
    """Drive a load-more endpoint until it stops saying anything new."""

    def __init__(
        self,
        targets: dict | None = None,
        governor: Governor | None = None,
        fetch: Fetch = page_get,
        logbook: Logbook | None = None,
        max_rounds: int = 12,
        idle_rounds: int = 2,
    ) -> None:
        self.targets = targets
        self.governor = governor
        self.fetch = fetch
        self.logbook = logbook
        self.max_rounds = max(1, int(max_rounds))
        self.idle_rounds = max(1, int(idle_rounds))
        self._refused = False

    def drive(
        self,
        feed_url: str,
        seed_body: str | None = None,
        items: Witness | None = None,
        cursor: Cursor | None = None,
        propagate_budget: bool = True,
    ) -> ScrollOutcome:
        """Read rounds until idle, dead, cursorless, or out of rounds."""
        require(feed_url, TECHNIQUE, self.targets, self.logbook)
        witness = items or _items_of
        body = seed_body if seed_body is not None else self._read(feed_url)
        if body is None:
            self._event(DEAD_END, feed_url)
            return ScrollOutcome(rounds=(), items=(), halted=DEAD_END)

        order: list[str] = []
        seen: set[str] = set()
        rounds: list[ScrollRound] = []
        halted: str | None = None
        # The seed is the baseline, not a round that can be idle: the tolerance
        # counts load-more responses that add nothing.
        self._record(0, feed_url, 200, body, witness, order, seen, rounds)
        idle = 0

        for index in range(1, self.max_rounds):
            if cursor is not None:
                next_url = cursor(index, feed_url, body)
            else:
                grammar = infer_grammar(self._evidence(body, feed_url, rounds))
                # Step from the URL just read, not from the feed we started at: an
                # inferred dialect whose first exemplar is page two would otherwise
                # treat that exemplar as page one and skip it.
                next_url = grammar.after(rounds[-1].url) if grammar else None
            if not next_url:
                halted = NO_CURSOR
                break
            if not visible(next_url, self.targets):
                # The feed's cursor left the operator's list: stop, send nothing.
                halted = OFF_ALLOWLIST
                break
            guard(next_url, self.targets)
            if next_url in {round_.url for round_ in rounds}:
                halted = DEAD_END
                break
            body = self._read(next_url, propagate_budget)
            if body is None:
                halted = BUDGET_EXHAUSTED if self._refused else DEAD_END
                break
            before = len(order)
            self._record(index, next_url, 200, body, witness, order, seen, rounds)
            fresh = len(order) - before
            # Accumulated, not reassigned: a tolerance of two means two silent
            # rounds in a row, and a counter that restarts at one can never get
            # there — the drive would run the whole cap out on a dead feed.
            idle = idle + 1 if not fresh else 0
            if idle >= self.idle_rounds:
                halted = IDLE
                break
        else:
            halted = MAX_ROUNDS

        self._event(halted, rounds[-1].url if rounds else feed_url)
        return ScrollOutcome(
            rounds=tuple(rounds),
            items=tuple(order),
            halted=halted,
            budget_exhausted=self._refused,
        )

    def _read(self, url: str, propagate_budget: bool = True) -> str | None:
        """One round, metered before it is sent. A refusal sends nothing."""
        self._refused = False
        if self.governor is not None:
            try:
                self.governor.acquire((urlsplit(url).hostname or "").lower(), PAGE)
            except BudgetExhausted:
                self._refused = True
                if propagate_budget:
                    raise
                return None
        response: PageResponse = self.fetch(url)
        return response.body.decode("utf-8", "replace") if response.status == 200 else None

    def _record(
        self,
        index: int,
        url: str,
        status: int,
        body: str,
        witness: Witness,
        order: list[str],
        seen: set[str],
        rounds: list[ScrollRound],
    ) -> None:
        found = [item for item in witness(body, url) if item not in seen]
        for item in found:
            seen.add(item)
            order.append(item)
        rounds.append(
            ScrollRound(
                index=index, url=url, status=status, items=tuple(found), fresh=len(found)
            )
        )
        if self.logbook is not None:
            self.logbook.event("scroll-round", url=url, round=index, fresh=len(found))

    @staticmethod
    def _evidence(body: str, feed_url: str, rounds: list[ScrollRound]) -> list[str]:
        """URLs the feed itself printed, plus the ones this walk has already used."""
        return extract_links(body, feed_url) + [round_.url for round_ in rounds]

    def _event(self, reason: str, url: str) -> None:
        if self.logbook is not None:
            self.logbook.event("scroll-halt", url=url, reason=reason)


def _items_of(body: str, base_url: str) -> list[str]:
    """The default witness: every link the fragment prints."""
    return extract_links(body, base_url)
