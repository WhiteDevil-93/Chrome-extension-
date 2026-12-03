"""Scope: which hosts may be contacted at all.

Thin wrapper over widepipe's target allowlist (``widepipe/targets.toml``) so
there is exactly one allowlist in the repo and one refusal vocabulary. Nothing
in this package sends a request without passing through :func:`guard`, and the
UI rule is hide-dont-warn: :func:`visible` answers False for an out-of-scope
host instead of surfacing an affordance the user cannot use.

An allowlist entry is a guardrail, never a grant of entitlement.
"""

from __future__ import annotations

from urllib.parse import urlsplit

from widepipe.targets import (
    DEFAULT_CONFIG,
    RedirectRefused,
    TargetDenied,
    assert_allowed,
    auth_required_for,
    load_targets,
    redact_target,
    redirect_allower,
)

# Site classes, derived from where a host sits in the allowlist. policy.py maps
# these to technique grants; they live here so scope has no dependency on policy.
LOOPBACK = "loopback"
SUBSCRIBED = "subscribed"
UNKNOWN = "unknown"

__all__ = [
    "DEFAULT_CONFIG",
    "LOOPBACK",
    "SUBSCRIBED",
    "UNKNOWN",
    "RedirectRefused",
    "TargetDenied",
    "allowlist_path",
    "assert_allowed",
    "auth_required",
    "guard",
    "load_targets",
    "redirect_allower",
    "redact_target",
    "site_class",
    "visible",
]


class SessionRequired(TargetDenied):
    """An allowlisted origin that demands a credential we do not hold."""


def allowlist_path():
    """Where the allowlist lives, for the doctor CLI."""
    return DEFAULT_CONFIG


def guard(url: str, targets: dict | None = None) -> str:
    """Return the normalised origin for ``url`` or raise :class:`TargetDenied`."""
    return assert_allowed(url, targets)


def visible(url: str, targets: dict | None = None) -> bool:
    """Whether to show an affordance for this host at all (no warning, no raise)."""
    try:
        guard(url, targets)
    except TargetDenied:
        return False
    return True


def site_class(url: str, targets: dict | None = None) -> str:
    """Classify a URL's origin for the policy table. Fail-closed to UNKNOWN."""
    try:
        cfg = targets if targets is not None else load_targets()
        origin = guard(url, cfg)
    except TargetDenied:
        return UNKNOWN
    host = (urlsplit(origin).hostname or "").lower()
    loopback = {h.lower() for h in cfg.get("allow", {}).get("loopback", [])}
    if host in loopback:
        return LOOPBACK
    return SUBSCRIBED


def auth_required(url: str, targets: dict | None = None) -> bool:
    """Whether this origin must carry a session credential (fail-closed)."""
    return auth_required_for(url, targets)
