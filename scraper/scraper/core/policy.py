"""What each class of site permits.

Every technique call site asks this module before it acts, so a decision is a
grant lookup with a reason code rather than a boolean that callers have to
remember. An unrecognised host lands on the conservative row: it may read the
page it is already looking at, and nothing else — no probing, no scrolling, no
replay. The grant table is printed by ``scraper doctor``.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from .targets import LOOPBACK, SUBSCRIBED, UNKNOWN, site_class

# Techniques, grouped by what they cost the target.
PAGE_TECHNIQUES = ("dom_dig", "manifest_hunter", "state_spelunker", "player_config")
NAV_TECHNIQUES = ("pagination", "scroll_driver", "link_graph", "sitemap", "archive")
BULK_TECHNIQUES = ("enumeration",)
SESSION_TECHNIQUES = ("api_reflector", "viewer_emulation")
TECHNIQUES = PAGE_TECHNIQUES + NAV_TECHNIQUES + BULK_TECHNIQUES + SESSION_TECHNIQUES

_GRANTS: dict[str, dict[str, tuple[str, ...]]] = {
    LOOPBACK: {
        "allowed": TECHNIQUES,
        "reason": "fixture-origin",
    },
    SUBSCRIBED: {
        # The operator's own subscription carries the enumeration and the CDP
        # replay lanes; a page they can read is evidence they may re-request.
        "allowed": PAGE_TECHNIQUES + NAV_TECHNIQUES + BULK_TECHNIQUES + ("api_reflector",),
        "reason": "subscribed-origin",
    },
    UNKNOWN: {
        # Only what the page already confesses, in its own document.
        "allowed": PAGE_TECHNIQUES,
        "reason": "unknown-site-class:page-confession-only",
    },
}


@dataclass(frozen=True)
class Decision:
    """A grant lookup's answer, always with the reason it was given."""

    allowed: bool
    technique: str
    site_class: str
    reason: str


def grant_table() -> dict[str, dict[str, tuple[str, ...]]]:
    """The table itself, for the doctor CLI and the tests that pin it."""
    return {name: dict(row) for name, row in _GRANTS.items()}


def grants_for(cls: str) -> tuple[str, ...]:
    """Techniques permitted for a class; an unknown class is the conservative row."""
    return _GRANTS.get(cls, _GRANTS[UNKNOWN])["allowed"]


def is_technique(name: str) -> bool:
    return name in TECHNIQUES


def decide(url: str, technique: str, targets: dict | None = None) -> Decision:
    """Permit or refuse ``technique`` against ``url``, with a reason code.

    Refusal is never silent and never raises: an unnameable technique is
    refused too, so a typo cannot become a grant.
    """
    cls = site_class(url, targets)
    if not is_technique(technique):
        return Decision(False, technique, cls, "unknown-technique")
    row = _GRANTS.get(cls, _GRANTS[UNKNOWN])
    if technique in row["allowed"]:
        return Decision(True, technique, cls, row["reason"])
    return Decision(False, technique, cls, f"not-granted-for-{cls}")


def permitted_names(cls: str, candidates: Iterable[str]) -> tuple[str, ...]:
    """Filter a caller's candidate techniques down to the granted ones."""
    allowed = set(grants_for(cls))
    return tuple(name for name in candidates if name in allowed)
