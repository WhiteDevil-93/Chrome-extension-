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
from .base import Finding, media_kind, require

TECHNIQUE = "state_spelunker"

# Script ids/values that carry whole-page state, in the shapes sites publish them.
_STATE_PATTERNS = (
    re.compile(r"""<script[^>]+id=["']__NEXT_DATA__["'][^>]*>(.*?)</script>""",
               re.IGNORECASE | re.DOTALL),
    re.compile(r"""window\.__NUXT__\s*=\s*(\{.*?\})\s*;?\s*(?:</script>|$)""",
               re.IGNORECASE | re.DOTALL),
    re.compile(r"""window\.__INITIAL_STATE__\s*=\s*(\{.*?\})\s*;?\s*(?:</script>|$)""",
               re.IGNORECASE | re.DOTALL),
)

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
                if self.logbook is not None:
                    self.logbook.event("state-not-json", origin=origin, url=page_url)
                continue
            for url, title in self._walk(data, None):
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
                blob = match.group(1)
                # window.__NUXT__ is often a function call returning the object;
                # keep only the outermost brace-balanced run.
                start = blob.find("{")
                if start < 0:
                    continue
                yield _balanced(blob, start), pattern.pattern

    def _walk(self, node: object, title: str | None):
        """Yield (url, nearest enclosing title) pairs from any nesting."""
        if isinstance(node, dict):
            own = title
            for key in _TITLE_KEYS:
                value = node.get(key)
                if isinstance(value, str) and value.strip():
                    own = value.strip()
                    break
            for value in node.values():
                yield from self._walk(value, own)
        elif isinstance(node, (list, tuple)):
            for item in node:
                yield from self._walk(item, title)
        elif isinstance(node, str):
            if media_kind(node) and node.startswith(("http://", "https://")):
                yield node, title
