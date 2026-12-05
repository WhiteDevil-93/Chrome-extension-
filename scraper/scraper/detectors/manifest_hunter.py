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
# A whole \uXXXX / \xXX token: text the decode pass was supposed to handle.
_ESCAPE_TOKEN = re.compile(r"\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}")

# A framework that serializes its player config as JSON escapes the slashes inside
# a URL (``videos\u002F…\u002F1080p.m3u8``). The raw text still has the extension,
# so the manifest regex matches — but it matches an escaped-slash fragment that
# absolutizes against the page origin, not the real host. Decoding \uXXXX (and
# \xXX) turns the escaped URL back into a plain one on its own host before we scan.
# We scan both the raw and the decoded text so a literal-backslash site is still
# seen, and a decoded-only site is newly seen; dedup by absolute URL collapses them.
def _decode_escapes(text: str) -> str:
    r"""Decode \uXXXX / \xXX escapes without breaking on malformed ones."""
    def _one(match: re.Match) -> str:
        try:
            return chr(int(match.group(1), 16))
        except ValueError:
            return match.group(0)
    return re.sub(r"\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})",
                  lambda m: _one(m) if m.group(1) else chr(int(m.group(2), 16)),
                  text)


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
            # A real URL never carries a literal backslash in the path. Text
            # still full of \uXXXX escapes is the undecoded twin (the decoded pass
            # covers it); a lone backslash from a \u005c in the source is a path
            # separator and is worth keeping rather than dropping. A backslash in
            # the query is a literal query character and is kept as-is.
            if "\\" in candidate:
                if _ESCAPE_TOKEN.search(candidate):
                    continue
                path_part, sep, query_part = candidate.partition("?")
                path_part = path_part.replace("\\", "/")
                candidate = path_part + sep + query_part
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
        # Scan the raw text and its escape-decoded twin: a manifest spelled with
        # \u002F slashes only becomes a real URL after decoding, while a plainly
        # written one is already there. Dedup happens on the absolute URL in hunt().
        out: list[str] = []
        for source in (text, _decode_escapes(text)):
            folded = source
            for _ in range(_MAX_FOLDS):
                folded_new = _CONCAT.sub(
                    lambda m: m.group(1) + m.group(2) + m.group(4) + m.group(3),
                    folded)
                if folded_new == folded:
                    break
                folded = folded_new
            for match in _MANIFEST_IN_TEXT.finditer(folded):
                token = match.group(0).strip("'\"")
                if token:
                    out.append(token)
        return out
