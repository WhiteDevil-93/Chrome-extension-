"""FIND: the media a page already confesses, in its own document or its own calls.

Five lanes, one vocabulary. Every lane returns :class:`~.base.Finding` records,
asks :mod:`scraper.core.policy` before acting, and refuses an out-of-scope
target through the shared allowlist guard — so a technique can be swapped for
another without any caller learning a new shape.
"""

from .api_reflector import ApiReflector, RecordedRequest
from .base import Finding, TechniqueRefused, media_kind
from .dom_dig import DomDig
from .manifest_hunter import ManifestHunter
from .player_config import PlayerConfig
from .state_spelunker import StateSpelunker

__all__ = [
    "ApiReflector",
    "DomDig",
    "Finding",
    "ManifestHunter",
    "PlayerConfig",
    "RecordedRequest",
    "StateSpelunker",
    "TechniqueRefused",
    "media_kind",
]
