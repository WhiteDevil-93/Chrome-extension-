"""Player configuration: jwplayer, Clappr, video.js say the file out loud.

``jwplayer(\"v\").setup({sources:[{file:\"/media/720.mp4\"}]})`` — the config
literal *is* the media list, and none of it is markup. This lane locates a
setup call, extracts the balanced object literal, and pulls the keys players
actually use (``file``, ``src``, ``sources``, ``manifest``, ``hlsUrl``,
``mp4Url``, ``dash``, ``playlist``, ``preloadURL``) out of it — quoted values
only, resolved against the page. A config too mangled to balance is skipped
with a named log line, never half-parsed into a wrong URL.
"""

from __future__ import annotations

import re

from ..core.logbook import Logbook
from .base import Finding, absolutize, media_kind, require

TECHNIQUE = "player_config"

_SETUPS = (
    # jwplayer("v").setup({ …  /  flowplayer({ …
    re.compile(
        r"""(?:jwplayer|flowplayer|Clappr\.Player|new\s+Clappr\.Player)"""
        r"""\s*(?:\([^()]*\))?\s*(?:\.\s*setup)?\s*\(\s*\{""",
        re.IGNORECASE,
    ),
    # videojs("id", { …  — the config rides inside the call itself.
    re.compile(r"""videojs\s*\(\s*['"][^'"]+['"]\s*,\s*\{""", re.IGNORECASE),
)
# Inside a player literal, every quoted string is a candidate: Clappr keeps
# bare strings in ``sources``, jwplayer nests them under ``file``, and
# media_kind() is what separates a clip from a caption language.
_QUOTED = re.compile(r"""["']([^"'\n]{2,400})["']""")


class PlayerConfig:
    """Extract media URLs from JS player configuration literals."""

    def __init__(self, targets: dict | None = None, logbook: Logbook | None = None) -> None:
        self.targets = targets
        self.logbook = logbook

    def extract(self, html_or_js: str, page_url: str) -> list[Finding]:
        require(page_url, TECHNIQUE, self.targets, self.logbook)
        seen: set[str] = set()
        findings: list[Finding] = []
        for literal in self._literals(html_or_js):
            for match in _QUOTED.finditer(literal):
                candidate = match.group(1).replace("\\/", "/")
                absolute = absolutize(page_url, candidate)
                if absolute is None or media_kind(absolute) is None:
                    continue
                if absolute in seen:
                    continue
                seen.add(absolute)
                findings.append(
                    Finding(url=absolute, technique=TECHNIQUE, kind=media_kind(absolute),
                            meta={"attribute": "player-config"})
                )
        return findings

    def _literals(self, text: str):
        """Balanced object literals handed to a known player's setup call."""
        from ._balanced import _balanced

        for pattern in _SETUPS:
            for match in pattern.finditer(text):
                start = match.end() - 1  # patterns end on the opening brace
                yield _balanced(text, start)
