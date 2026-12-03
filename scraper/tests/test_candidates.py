"""Candidates: bounded neighbours in the nearest-first order, and one non-strategy.

The discrimination test for this module is the slug case: a slug slot is a real
shape, but guessing words is not enumeration, so it generates zero candidates.
Delete that branch and a sweep spends a host's whole daily probe budget on
adjectives.
"""

from __future__ import annotations

from scraper.enumeration.candidates import (
    DAY_WINDOW_STRATEGY,
    NEIGHBOR,
    PREFIX,
    generate,
    generate_all,
)
from scraper.enumeration.grammar import infer_grammar


def _grammar(exemplars: list[str]):
    found = infer_grammar(exemplars)
    assert len(found) == 1
    return found[0]


NUMERIC_PAIR = [
    "http://127.0.0.1:8000/media/100.mp4",
    "http://127.0.0.1:8000/media/101.mp4",
]


def _tail(url: str) -> str:
    return url.rsplit("/", 1)[-1]


def test_numeric_neighbours_go_both_ways_and_stop_at_the_budget():
    candidates = generate(_grammar(NUMERIC_PAIR))
    assert len(candidates) == 19
    observed = {_tail(url) for url in NUMERIC_PAIR}
    assert all(candidate.url not in observed for candidate in candidates)
    first = candidates[0]
    assert _tail(first.url) == "099.mp4"
    assert (first.strategy, first.segment, first.offset, first.width) == (NEIGHBOR, 2, -1, 3)
    assert [_tail(candidate.url) for candidate in candidates[:6]] == [
        "099.mp4",
        "102.mp4",
        "098.mp4",
        "103.mp4",
        "097.mp4",
        "104.mp4",
    ]


def test_the_neighbour_budget_is_per_side_not_total():
    tails = [_tail(candidate.url) for candidate in generate(_grammar(NUMERIC_PAIR), max_neighbors=2)]
    assert tails == ["099.mp4", "102.mp4", "098.mp4"]


def test_generated_values_keep_the_observed_padding_and_prefix():
    grammar = _grammar(
        [
            "http://127.0.0.1:8000/clips/video_0042.mp4",
            "http://127.0.0.1:8000/clips/video_0043.mp4",
        ]
    )
    tails = [_tail(candidate.url) for candidate in generate(grammar, max_neighbors=2)]
    assert tails == ["video_0041.mp4", "video_0044.mp4", "video_0040.mp4"]


def test_neighbours_below_the_padding_width_stay_the_same_width():
    tails = [_tail(candidate.url) for candidate in generate(_grammar(NUMERIC_PAIR))]
    assert "099.mp4" in tails
    assert "090.mp4" in tails
    assert all(len(tail.split(".")[0]) == 3 for tail in tails)


def test_a_slot_at_zero_walks_up_only_and_stops_at_the_end_of_the_address_space():
    grammar = _grammar(
        [
            "http://127.0.0.1:8000/media/000.mp4",
            "http://127.0.0.1:8000/media/001.mp4",
        ]
    )
    tails = [_tail(candidate.url) for candidate in generate(grammar)]
    assert len(tails) == 9
    assert tails[0] == "002.mp4"
    assert all(int(tail.split(".")[0]) >= 0 for tail in tails)


def test_a_date_window_never_repeats_the_observed_day():
    grammar = _grammar(
        [
            "http://127.0.0.1:8000/daily/2024-05-12.mp4",
            "http://127.0.0.1:8000/daily/2024-05-13.mp4",
        ]
    )
    candidates = generate(grammar)
    assert [_tail(candidate.url) for candidate in candidates] == [
        "2024-05-11.mp4",
        "2024-05-14.mp4",
        "2024-05-10.mp4",
        "2024-05-15.mp4",
        "2024-05-09.mp4",
    ]
    assert all(candidate.strategy == DAY_WINDOW_STRATEGY for candidate in candidates)
    assert [candidate.offset for candidate in candidates] == [-1, 2, -2, 3, -3]


def test_a_date_window_rolls_over_month_and_year_boundaries():
    grammar = _grammar(
        [
            "http://127.0.0.1:8000/daily/2024-05-31.mp4",
            "http://127.0.0.1:8000/daily/2024-06-01.mp4",
        ]
    )
    tails = [_tail(candidate.url) for candidate in generate(grammar)]
    assert "2024-06-03.mp4" in tails
    assert "2024-05-28.mp4" in tails


def test_a_hash_slot_is_regenerated_as_shorter_prefixes():
    grammar = _grammar(
        [
            "http://127.0.0.1:8000/k/a1b2c3d4e5f6.mp4",
            "http://127.0.0.1:8000/k/0f1e2d3c4b5a.mp4",
        ]
    )
    candidates = generate(grammar)
    assert [_tail(candidate.url) for candidate in candidates] == ["a1b2c3d4.mp4", "a1b2.mp4"]
    assert [candidate.width for candidate in candidates] == [8, 4]
    assert all(candidate.strategy == PREFIX and candidate.offset is None for candidate in candidates)


def test_a_slug_slot_generates_nothing_at_all():
    grammar = _grammar(
        [
            "http://127.0.0.1:8000/slug/fun-clip.mp4",
            "http://127.0.0.1:8000/slug/raw-clip.mp4",
        ]
    )
    assert grammar.slot_indexes == (2,)
    assert generate(grammar) == []


def test_generate_all_dedupes_what_overlapping_grammars_produce():
    grammar = _grammar(NUMERIC_PAIR)
    assert len(generate_all([grammar])) == len(generate(grammar))
    assert len(generate_all([grammar, grammar])) == len(generate(grammar))
    assert len(generate_all([])) == 0
