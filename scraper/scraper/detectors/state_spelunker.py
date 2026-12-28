"""The state blob: media the framework serialized for its own hydration.

``__NEXT_DATA__``, ``__NUXT__``, ``__INITIAL_STATE__`` — the page's video
library, in JSON, nested five objects deep, invisible to every DOM sweep
because it never becomes a tag until the user scrolls there. This is the
deep-harvest resurrection: one document already in hand holds the entire
catalogue the infinite scroll would take forty scrolls to reveal.

The walk is recursive and title-aware: when a media URL sits in a mapping that
also names itself (``title``/``name``/``label``/``caption``/``fileName``), the
finding carries that name forward — which is what lets a downloaded file be
named after the content instead of after the CDN path.
"""

from __future__ import annotations

import json
import re

from ..core.logbook import Logbook
from ._balanced import _balanced
from .base import Finding, absolutize, media_kind, require

TECHNIQUE = "state_spelunker"

# Script ids/values that carry whole-page state, in the shapes sites publish them.
_STATE_PATTERNS = (
    re.compile(r"""<script[^>]+id=["']__NEXT_DATA__["'][^>]*>(.*?)</script>""",
               re.IGNORECASE | re.DOTALL),
    # __NUXT__ is assigned either directly (window.__NUXT__ = {...}) or as a member
    # of its config object (window.__NUXT__.config = {...}), the shape Nuxt 3 emits —
    # often both on one line (``__NUXT__={};__NUXT__.config={...}``). Match each
    # assignment's opening brace and let _balanced recover the whole object, so an
    # empty ``={}`` twin never shadows the populated ``.config={...}`` sibling.
    re.compile(r"""window\.__NUXT__(?:\.config)?\s*=\s*(\{)""",
               re.IGNORECASE),
    re.compile(r"""(?:window\.)?__INITIAL_STATE__\s*=\s*(\{.*?\})\s*;?\s*(?:</script>|$)""",
               re.IGNORECASE | re.DOTALL),
)

# A JS object literal is not JSON: keys are bare (public:{apiBase:"/api"}). Quote
# every unquoted key so json.loads can parse a framework's hydration blob. Only run
# as a fallback after a direct parse failed, and never inside a string value.
def _coerce_json(blob: str) -> str:
    """Quote bare object keys in a JS-literal blob; leave string values untouched."""
    out = []
    in_string = False
    escaped = False
    n = len(blob)
    i = 0
    while i < n:
        ch = blob[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        # A single-quoted value is a JS string, not JSON: rewrite it as a
        # double-quoted one (escaping any inner quote) so the blob can parse.
        # Left alone, the colon inside a value like 'a:b' was read as a key
        # separator and every single-quoted blob failed json.loads.
        if ch == "'":
            out.append('"')
            i += 1
            while i < n:
                inner = blob[i]
                if inner == "\\" and i + 1 < n:
                    nxt = blob[i + 1]
                    out.append("'" if nxt == "'" else inner + nxt)
                    i += 2
                    continue
                if inner == "'":
                    out.append('"')
                    i += 1
                    break
                out.append('\\"' if inner == '"' else inner)
                i += 1
            continue
        # Outside a string: a bare identifier followed by ':' is an unquoted key.
        if ch.isalpha() or ch in "_$":
            j = i
            while j < n and (blob[j].isalnum() or blob[j] in "_$"):
                j += 1
            word = blob[i:j]
            k = j
            while k < n and blob[k] == " ":
                k += 1
            if k < n and blob[k] == ':':
                out.append('"' + word + '"')
                i = j
                continue
        out.append(ch)
        i += 1
    return "".join(out)

_TITLE_KEYS = ("title", "name", "label", "caption", "filename", "description")


class StateSpelunker:
    """Recursive walk of the page's embedded JSON state, media-first."""

    def __init__(self, targets: dict | None = None, logbook: Logbook | None = None) -> None:
        self.targets = targets
        self.logbook = logbook

    def spelunk(self, html: str, page_url: str) -> list[Finding]:
        require(page_url, TECHNIQUE, self.targets, self.logbook)
        findings: list[Finding] = []
        seen: set[str] = set()
        for blob, origin in self._blobs(html):
            try:
                data = json.loads(blob)
            except ValueError:
                # A JS-literal blob (bare keys) is still the page's state; quote
                # the keys and retry before giving up on it.
                try:
                    data = json.loads(_coerce_json(blob))
                except ValueError:
                    if self.logbook is not None:
                        self.logbook.event("state-not-json", origin=origin, url=page_url)
                    continue
            for url, title in self._walk(data, None, page_url):
                if url in seen:
                    continue
                seen.add(url)
                findings.append(
                    Finding(url=url, technique=TECHNIQUE, kind=media_kind(url),
                            title=title, meta={"attribute": origin})
                )
        return findings

    def _blobs(self, html: str):
        for pattern in _STATE_PATTERNS:
            for match in pattern.finditer(html):
                # Balance from the first opening brace inside the matched region,
                # so both the ``\{`` capture (Nuxt) and the ``(.*?)`` captures
                # (__NEXT_DATA__/__INITIAL_STATE__) recover the whole object.
                offset = html.find("{", match.start(1), match.end(1) + 1)
                if offset < 0:
                    continue
                blob = _balanced(html, offset)
                if len(blob) <= 2:  # an empty {} carries no state
                    continue
                yield blob, pattern.pattern

    def _walk(self, node: object, title: str | None, base_url: str | None = None):
        """Yield (absolute URL, nearest enclosing title) pairs from any nesting."""
        if isinstance(node, dict):
            own = title
            for key in _TITLE_KEYS:
                value = node.get(key)
                if isinstance(value, str) and value.strip():
                    own = value.strip()
                    break
            for value in node.values():
                yield from self._walk(value, own, base_url)
        elif isinstance(node, (list, tuple)):
            for item in node:
                yield from self._walk(item, title, base_url)
        elif isinstance(node, str):
            absolute = absolutize(base_url or "", node)
            if absolute and media_kind(absolute):
                yield absolute, title
