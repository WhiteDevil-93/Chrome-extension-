"""Candidates: the neighbours a grammar admits, in the order worth trying them.

Three generation strategies, all cheap and all bounded, plus one deliberate
non-strategy. Numeric slots yield neighbours on both sides of the observed
value, keeping the observed zero-padding so ``0042`` reaches ``0041`` and
``0043`` rather than unpadded numbers the site never used. Date slots yield a
window of days either side, never the observed day itself. Hash slots are tried
as shorter prefixes, the shape truncated CDN keys are re-requested in. Slug
slots generate nothing at all: guessing words is not enumeration, and a
guessed-word sweep spends a host's whole budget to prove nothing.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Iterable
from dataclasses import dataclass

from .grammar import DATE, HASH, NUMERIC, Grammar, Slot

MAX_NEIGHBORS = 10
DAY_WINDOW = 3

NEIGHBOR = "numeric-neighbor"
DAY_WINDOW_STRATEGY = "date-window"
PREFIX = "hash-prefix"


@dataclass(frozen=True)
class Candidate:
    """One URL to validate, and why it was generated."""

    url: str
    strategy: str
    segment: int
    offset: int | None = None
    width: int | None = None


def generate(
    grammar: Grammar,
    max_neighbors: int = MAX_NEIGHBORS,
    day_window: int = DAY_WINDOW,
) -> list[Candidate]:
    """Every candidate this grammar admits, deduped, nearest first."""
    seen: set[str] = set()
    out: list[Candidate] = []
    for index in grammar.slot_indexes:
        slot = grammar.slot_at(index)
        if slot is None:
            continue
        for replacement, strategy, offset, width in _values(slot, max_neighbors, day_window):
            url = grammar.render({index: replacement})
            if url in seen or url in grammar.exemplars:
                continue
            seen.add(url)
            out.append(
                Candidate(url=url, strategy=strategy, segment=index, offset=offset, width=width)
            )
    return out


def generate_all(
    grammars: Iterable[Grammar],
    max_neighbors: int = MAX_NEIGHBORS,
    day_window: int = DAY_WINDOW,
) -> list[Candidate]:
    """Candidates across grammars, deduped across origins as well as within one."""
    seen: set[str] = set()
    out: list[Candidate] = []
    for grammar in grammars:
        for candidate in generate(grammar, max_neighbors, day_window):
            if candidate.url in seen:
                continue
            seen.add(candidate.url)
            out.append(candidate)
    return out


def _values(
    slot: Slot, max_neighbors: int, day_window: int
) -> list[tuple[str, str, int | None, int | None]]:
    if slot.kind == NUMERIC:
        return _numeric(slot, max_neighbors)
    if slot.kind == DATE:
        return _dates(slot, day_window)
    if slot.kind == HASH:
        return _hash_prefixes(slot)
    return []


def _numeric(slot: Slot, max_neighbors: int) -> list[tuple[str, str, int | None, int | None]]:
    if not slot.value.isdigit():
        return []
    base = int(slot.value)
    out: list[tuple[str, str, int | None, int | None]] = []
    for step in range(1, max(0, int(max_neighbors)) + 1):
        for offset in (step, -step):
            value = base + offset
            if value < 0:
                continue
            out.append((str(value).zfill(slot.width), NEIGHBOR, offset, slot.width))
    return out


def _dates(slot: Slot, day_window: int) -> list[tuple[str, str, int | None, int | None]]:
    parsed = _parse_date(slot.value)
    if parsed is None:
        return []
    text, date, separator = parsed
    out: list[tuple[str, str, int | None, int | None]] = []
    for step in range(1, max(0, int(day_window)) + 1):
        for offset in (step, -step):
            moved = date + dt.timedelta(days=offset)
            out.append((_format_date(moved, separator), DAY_WINDOW_STRATEGY, offset, None))
    return out


def _hash_prefixes(slot: Slot) -> list[tuple[str, str, int | None, int | None]]:
    """Shorter keys, stepping down four characters at a time to a floor of four."""
    out: list[tuple[str, str, int | None, int | None]] = []
    for width in range(len(slot.value) - 4, 3, -4):
        out.append((slot.value[:width], PREFIX, None, width))
    return out


def _parse_date(value: str) -> tuple[str, dt.date, str] | None:
    if len(value) < 10:
        return None
    separator = value[4]
    try:
        year, month, day = int(value[0:4]), int(value[5:7]), int(value[8:10])
        return value, dt.date(year, month, day), separator
    except ValueError:
        return None


def _format_date(value: dt.date, separator: str) -> str:
    if separator not in "-/":
        separator = "-"
    return f"{value.year:04d}{separator}{value.month:02d}{separator}{value.day:02d}"
