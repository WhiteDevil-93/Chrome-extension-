"""URL grammar: what a set of known URLs admits about its neighbours.

Port of the shelved ``lib/url-oracle.js`` design with one deliberate change. The
JS version aligned exemplars on their longest common *character* prefix, which
cuts mid-segment: ``/media/100.mp4`` and ``/media/101.mp4`` share ``/media/10``,
so the stem it carried forward was a fragment and the slot it inferred was the
last digit of a number sliced in half. Alignment here is by path *segment*: a
segment identical across exemplars is fixed text, and a segment that differs
holds one slot plus whatever literal surrounds it — ``video_0042.mp4`` is the
literal ``video_``, a numeric slot ``0042`` of width 4, and the literal
``.mp4``. That literal is why extensions survive inference, which is what makes
the grammar usable on media URLs at all.

Exemplars that disagree on segment count yield no grammar for that host rather
than a guess: with no fact of the matter about which segment moves, there is
nothing polite to enumerate.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

MIN_EXEMPLARS = 2

NUMERIC = "numeric"
DATE = "date"
HASH = "hash"
SLUG = "slug"
SLOT_KINDS = (DATE, NUMERIC, HASH, SLUG)

# What a slot may contain, per kind. A wider class is tried first so a date is
# not mistaken for three numbers, and each kind is then held to its own exact
# shape by the value regexes below.
DATE_CHARS = frozenset("0123456789-/")
NUMERIC_CHARS = frozenset("0123456789")
HASH_CHARS = frozenset("0123456789abcdefABCDEF")
SLUG_CHARS = frozenset(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-"
)

# A mixed-separator date cannot be regenerated faithfully, so it is not a date.
DATE_VALUE_RE = re.compile(r"\d{4}([/-])\d{2}\1\d{2}")
NUMERIC_VALUE_RE = re.compile(r"\d+")
HASH_VALUE_RE = re.compile(r"[0-9a-f]{8,}", re.IGNORECASE)
SLUG_VALUE_RE = re.compile(r"[a-z0-9][a-z0-9-]{4,}", re.IGNORECASE)

_KIND_CHARS: dict[str, frozenset[str]] = {
    DATE: DATE_CHARS,
    NUMERIC: NUMERIC_CHARS,
    HASH: HASH_CHARS,
    SLUG: SLUG_CHARS,
}
_KIND_VALUE_RE = {
    DATE: DATE_VALUE_RE,
    NUMERIC: NUMERIC_VALUE_RE,
    HASH: HASH_VALUE_RE,
    SLUG: SLUG_VALUE_RE,
}


@dataclass(frozen=True)
class Slot:
    """The varying part of one path segment, with the literal around it."""

    kind: str
    prefix: str = ""
    suffix: str = ""
    value: str = ""
    width: int = 0

    def original(self) -> str:
        return self.prefix + self.value + self.suffix

    def render(self, replacement: str) -> str:
        return self.prefix + str(replacement) + self.suffix


@dataclass(frozen=True)
class Segment:
    """One path segment: fixed text, or a slot. Never both."""

    text: str = ""
    slot: Slot | None = None

    @property
    def is_slot(self) -> bool:
        return self.slot is not None

    def original(self) -> str:
        return self.text if self.slot is None else self.slot.original()


@dataclass(frozen=True)
class Grammar:
    """One origin's shape: scheme, host (port included), and its segments."""

    origin: str
    segments: tuple[Segment, ...]
    exemplars: tuple[str, ...]

    @property
    def host(self) -> str:
        """The netloc, port included — this is what the allowlist and budgets key on."""
        return urlsplit(self.origin).netloc

    @property
    def path(self) -> str:
        return "/".join(segment.original() for segment in self.segments)

    @property
    def slot_indexes(self) -> tuple[int, ...]:
        return tuple(i for i, segment in enumerate(self.segments) if segment.is_slot)

    def slot_at(self, index: int) -> Slot | None:
        return self.segments[index].slot

    def original(self) -> str:
        return self.origin + self.path

    def render(self, values: Mapping[int, str] | None = None) -> str:
        """Rebuild the path with slot ``index`` replaced by a generated value."""
        given = values or {}
        parts: list[str] = []
        for index, segment in enumerate(self.segments):
            if segment.slot is None:
                parts.append(segment.text)
            else:
                parts.append(segment.slot.render(given.get(index, segment.slot.value)))
        return self.origin + "/".join(parts)


def infer_grammar(exemplars: Iterable[str]) -> tuple[Grammar, ...]:
    """One grammar per origin that at least two exemplars agree on shape-wise."""
    grouped: dict[str, list[str]] = {}
    for raw in exemplars:
        url = str(raw)
        parsed = urlsplit(url)
        netloc = (parsed.netloc or "").lower()
        if not netloc or parsed.scheme not in ("http", "https"):
            continue
        bucket = grouped.setdefault(f"{parsed.scheme}://{netloc}", [])
        if url not in bucket:
            bucket.append(url)
    found: list[Grammar] = []
    for origin, urls in grouped.items():
        grammar = _grammar_for_origin(origin, urls)
        if grammar is not None:
            found.append(grammar)
    return tuple(found)


def _grammar_for_origin(origin: str, urls: list[str]) -> Grammar | None:
    if len(urls) < MIN_EXEMPLARS:
        return None
    split = [(urlsplit(url).path or "/").split("/") for url in urls]
    depth = len(split[0])
    if any(len(parts) != depth for parts in split):
        return None
    segments: list[Segment] = []
    for index in range(depth):
        values = tuple(parts[index] for parts in split)
        if len(set(values)) == 1:
            segments.append(Segment(text=values[0]))
            continue
        varied = _classify_segment(values)
        if varied is None:
            return None
        segments.append(varied)
    if not any(segment.is_slot for segment in segments):
        return None
    return Grammar(origin=origin, segments=tuple(segments), exemplars=tuple(urls))


def _classify_segment(values: tuple[str, ...]) -> Segment | None:
    """One slot for a segment that differs across exemplars, or None."""
    positions = _differing_positions(values)
    for kind in SLOT_KINDS:
        span = _slot_span(values, positions, _KIND_CHARS[kind])
        if span is None:
            continue
        start, stop = span
        texts = [value[start:stop] for value in values]
        if not all(_KIND_VALUE_RE[kind].fullmatch(text or "") for text in texts):
            continue
        anchor = values[0]
        return Segment(
            slot=Slot(
                kind=kind,
                prefix=anchor[:start],
                suffix=anchor[stop:],
                value=anchor[start:stop],
                width=stop - start,
            )
        )
    return None


def _differing_positions(values: tuple[str, ...]) -> set[int]:
    """Character positions where the values are not all the same."""
    positions: set[int] = set()
    for index in range(max(len(value) for value in values)):
        seen = {(value[index] if index < len(value) else None) for value in values}
        if len(seen) > 1:
            positions.add(index)
    return positions


def _slot_span(
    values: tuple[str, ...], positions: set[int], chars: frozenset[str]
) -> tuple[int, int] | None:
    """The widest run of ``chars`` covering every differing position, in all values.

    Widening past the positions that differ is the whole point: in
    ``100.mp4``/``101.mp4`` only the last digit varies, but the number is
    ``100``/``101``, so the slot has to be all three digits or the neighbours it
    generates are nonsense.
    """
    if not positions:
        return None
    start = min(positions)
    stop = max(positions) + 1
    for value in values:
        if any(index >= len(value) or value[index] not in chars for index in range(start, stop)):
            return None
    while start > 0 and all(value[start - 1] in chars for value in values):
        start -= 1
    shortest = min(len(value) for value in values)
    while stop < shortest and all(value[stop] in chars for value in values):
        stop += 1
    return start, stop
