"""Manifests the page hides in its JavaScript, including ones split in pieces.

A player that builds its playlist URL with string concatenation
(``"https://cdn." + tenant + ".test/hls/" + "master.m3u8"``) defeats a plain
URL regex: the extension is there, the scheme is there, but no single quoted
string is a URL. This lane folds adjacent *literal* operands of ``+`` together
(``"a" + "b"`` → ``"ab"``, repeatedly, to a bounded depth) before scanning, so
concatenated literals reassemble while a variable in the middle (``"a" + x +
"b"``) is honestly left alone — we never guess what a variable holds, we only
rejoin what the source already spells out.
"""

from __future__ import annotations

import re

from ..core.logbook import Logbook
from .base import KIND_MANIFEST, Finding, absolutize, media_kind, require

TECHNIQUE = "manifest_hunter"

_MANIFEST_IN_TEXT = re.compile(
    r"""https?://[^\s"'<>()]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>()]*)?|"""
    r"""(?<![\w./-])[^\s"'<>()]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>()]*)?""",
    re.IGNORECASE,
)
# Two string literals joined by +: fold them, iterate, fold again.
_CONCAT = re.compile(r"""(['"])((?:[^'"\\]|\\.)*)\1\s*\+\s*(['"])((?:[^'"\\]|\\.)*)\3""")
_MAX_FOLDS = 12


class ManifestHunter:
    """Find .m3u8/.mpd URLs in script text, direct or concatenated."""

    def __init__(self, targets: dict | None = None, logbook: Logbook | None = None) -> None:
        self.targets = targets
        self.logbook = logbook

    def hunt(self, text: str, page_url: str) -> list[Finding]:
        require(page_url, TECHNIQUE, self.targets, self.logbook)
        seen: set[str] = set()
        findings: list[Finding] = []
        for candidate in self._candidates(text):
            absolute = absolutize(page_url, candidate)
            if absolute is None or media_kind(absolute) != KIND_MANIFEST:
                continue
            if absolute in seen:
                continue
            seen.add(absolute)
            findings.append(
                Finding(url=absolute, technique=TECHNIQUE, kind=KIND_MANIFEST,
                        meta={"attribute": "script"})
            )
        return findings

    def _candidates(self, text: str) -> list[str]:
        folded = text
        for _ in range(_MAX_FOLDS):
            folded_new = _CONCAT.sub(lambda m: m.group(1) + m.group(2) + m.group(4) + m.group(3),
                                     folded)
            if folded_new == folded:
                break
            folded = folded_new
        out: list[str] = []
        for match in _MANIFEST_IN_TEXT.finditer(folded):
            token = match.group(0).strip("'\"")
            if token:
                out.append(token)
        return out
