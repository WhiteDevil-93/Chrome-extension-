"""Driving a load-more feed to its idle point, and paying for nothing after it.

An endless gallery's only honest end is silence, so the driver counts *items*
and stops after ``idle_rounds`` rounds that added none. Everything here is
proven by the fetcher's own request log: a feed that repeats itself must not be
asked again ten more times, a cursor that names a host off the list must send
nothing there, and a grant the governor refused must cost the host zero
requests — with the option, both ways, to raise or to report.
"""

from __future__ import annotations

import re

import pytest

from scraper.core.budget import BudgetExhausted, Governor, Policy
from scraper.core.logbook import Logbook
from scraper.digging._fetch import PageResponse
from scraper.digging.scroll_driver import (
    BUDGET_EXHAUSTED,
    DEAD_END,
    IDLE,
    MAX_ROUNDS,
    NO_CURSOR,
    OFF_ALLOWLIST,
    ScrollDriver,
)

FEED = "https://media.test/feed"


class Recorder:
    """An injected fetch: canned bodies per URL, and a log of what was asked."""

    def __init__(self, pages: dict[str, str]) -> None:
        self.pages = pages
        self.urls: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        self.urls.append(url)
        body = self.pages.get(url)
        if body is None:
            return PageResponse(status=404)
        return PageResponse(status=200, body=body.encode())


def clips(body: str, base_url: str) -> list[str]:
    """A witness that reads the feed's own item markers, not its navigation."""
    return re.findall(r'data-clip="([^"]+)"', body)


def feed(names: list[str], links: list[str] | None = None) -> str:
    markers = "".join(f'<div data-clip="{name}"></div>' for name in names)
    nav = "".join(f'<a href="{link}">more</a>' for link in (links or []))
    return f"<html>{markers}{nav}</html>"


def counting_cursor(index: int, feed_url: str, body: str) -> str:
    return f"{feed_url}?page={index}"


def test_a_feed_that_stops_saying_anything_new_halts_before_its_own_cap(subscribed_cfg) -> None:
    pages = {
        f"{FEED}?page=1": feed(["a", "b"], ["?page=2"]),
        f"{FEED}?page=2": feed(["c"], ["?page=3"]),
        f"{FEED}?page=3": feed(["a"], ["?page=4"]),
        f"{FEED}?page=4": feed(["b"], ["?page=5"]),
        f"{FEED}?page=5": feed(["c"], ["?page=6"]),
    }
    fetch = Recorder(pages)
    logbook = Logbook()

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch, logbook=logbook,
                           max_rounds=12, idle_rounds=2).drive(
        FEED, seed_body=feed([], ["?page=1"]), items=clips, cursor=counting_cursor
    )

    assert outcome.halted == IDLE
    # The seed plus four rounds: idle the moment two consecutive rounds were
    # silent, six rounds of cap still unspent.
    assert len(outcome.rounds) == 5
    assert outcome.items == ("a", "b", "c")
    assert [e["reason"] for e in logbook.tail(20) if e["kind"] == "scroll-halt"] == [IDLE]


def test_a_feed_that_answers_with_its_own_first_page_is_over_not_patient(subscribed_cfg) -> None:
    """The generator feed: 200 forever, always the same items."""
    same = feed(["a", "b"])
    fetch = Recorder({f"{FEED}?page={n}": same for n in range(1, 12)})

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch,
                           max_rounds=12, idle_rounds=2).drive(
        FEED, seed_body=same, items=clips, cursor=counting_cursor
    )

    assert outcome.halted == IDLE
    # Seed plus exactly the two silent rounds the tolerance allows.
    assert len(outcome.rounds) == 3
    assert [round_.fresh for round_ in outcome.rounds] == [2, 0, 0]


def test_an_inferred_cursor_does_not_skip_the_first_page_the_feed_named(subscribed_cfg) -> None:
    """The driver holds ``/feed``; the feed names ``?page=2`` and ``?page=3``.

    Those exemplars start the dialect's count at two, and a walker that read the
    smallest exemplar as page one would ask for page three first and never see
    page two at all.
    """
    pages = {
        f"{FEED}?page=2": feed(["a"], ["?page=3"]),
        f"{FEED}?page=3": feed(["b"], ["?page=4"]),
    }
    fetch = Recorder(pages)

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch,
                           max_rounds=3, idle_rounds=2).drive(
        FEED, seed_body=feed([], ["?page=2", "?page=3"]), items=clips
    )

    assert fetch.urls == [f"{FEED}?page=2", f"{FEED}?page=3"]
    assert outcome.halted == MAX_ROUNDS
    assert outcome.items == ("a", "b")


def test_a_cursor_that_names_nothing_ends_the_drive(subscribed_cfg) -> None:
    fetch = Recorder({})

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch).drive(
        FEED, seed_body=feed(["a"]), cursor=lambda index, url, body: None
    )

    assert outcome.halted == NO_CURSOR
    assert len(outcome.rounds) == 1
    assert fetch.urls == []


def test_a_cursor_that_leaves_the_list_halts_and_sends_nothing_there(subscribed_cfg) -> None:
    fetch = Recorder({})

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch).drive(
        FEED,
        seed_body=feed(["a"]),
        cursor=lambda index, url, body: "https://elsewhere.example/feed",
    )

    assert outcome.halted == OFF_ALLOWLIST
    assert fetch.urls == []


def test_a_round_that_dies_halts_the_drive(subscribed_cfg) -> None:
    fetch = Recorder({f"{FEED}?page=1": feed(["a"])})

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch).drive(
        FEED, seed_body=feed([], ["?page=1"]), items=clips, cursor=counting_cursor
    )

    assert outcome.halted == DEAD_END
    assert outcome.items == ("a",)


def test_a_refused_grant_costs_the_host_no_requests_and_says_which_halt_it_was(subscribed_cfg) -> None:
    fetch = Recorder({f"{FEED}?page={n}": feed([f"c{n}"]) for n in range(1, 12)})

    outcome = ScrollDriver(
        targets=subscribed_cfg,
        fetch=fetch,
        governor=Governor(Policy(pages_per_min=1)),
    ).drive(FEED, seed_body=feed([]), cursor=counting_cursor, propagate_budget=False)

    assert outcome.halted == BUDGET_EXHAUSTED
    assert outcome.budget_exhausted is True
    # One round went out on the single grant; the refused round was never sent.
    assert fetch.urls == [f"{FEED}?page=1"]


def test_a_refused_grant_can_be_raised_instead_of_reported(subscribed_cfg) -> None:
    fetch = Recorder({f"{FEED}?page={n}": feed([f"c{n}"]) for n in range(1, 12)})

    with pytest.raises(BudgetExhausted) as raised:
        ScrollDriver(
            targets=subscribed_cfg,
            fetch=fetch,
            governor=Governor(Policy(pages_per_min=1)),
        ).drive(FEED, seed_body=feed([]), cursor=counting_cursor)

    assert raised.value.kind == "page"
    assert fetch.urls == [f"{FEED}?page=1"]


def test_the_drive_stops_at_its_round_cap_even_when_the_feed_keeps_talking(subscribed_cfg) -> None:
    pages = {f"{FEED}?page={n}": feed([f"c{n}"]) for n in range(1, 12)}
    fetch = Recorder(pages)

    outcome = ScrollDriver(targets=subscribed_cfg, fetch=fetch,
                           max_rounds=4, idle_rounds=2).drive(
        FEED, seed_body=feed([]), items=clips, cursor=counting_cursor
    )

    assert outcome.halted == MAX_ROUNDS
    assert len(outcome.rounds) == 4
    assert len(fetch.urls) == 3
