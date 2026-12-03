"""The one place this package touches widepipe, and it fails closed.

widepipe owns the pieces a discovery engine must not reimplement: the target
allowlist and its refusal vocabulary, log redaction, a transport that confines
redirects to the allowlist, and the manifest description its acquisition
pipeline consumes. Reusing them means one vocabulary for "refused" across the
repo and one place where a widepipe change shows up as a scraper failure.

Without widepipe installed there is nothing this package can do about scope, so
import fails here with one classified error naming what is missing, rather than
a bare ``ModuleNotFoundError`` surfacing from whatever module happened to be
imported first. That is the only honest degradation: a discovery run whose
allowlist is absent must not proceed.
"""

from __future__ import annotations

import os

__all__ = [
    "DEFAULT_CONFIG",
    "GuardrailError",
    "Manifest",
    "RedirectRefused",
    "TargetDenied",
    "ToolkitMissing",
    "TransportError",
    "assert_allowed",
    "auth_required_for",
    "confined_request",
    "load_targets",
    "parse_manifest",
    "redact",
    "redact_target",
    "redirect_allower",
    "toolkit_report",
    "widepipe_version",
]

# The contract this package is wired to, named so a refusal can list it.
REQUIRED_NAMES = (
    "widepipe._http: request, TransportError",
    "widepipe.guardrails: redact, GuardrailError",
    "widepipe.manifest: Manifest, parse_manifest",
    "widepipe.targets: assert_allowed, auth_required_for, load_targets, "
    "redirect_allower, redact_target, TargetDenied, RedirectRefused, DEFAULT_CONFIG",
)


class ToolkitMissing(RuntimeError):
    """widepipe is absent, or lacks a name this package is wired to."""


try:
    import widepipe as _widepipe
    from widepipe._http import TransportError
    from widepipe._http import request as confined_request
    from widepipe.guardrails import GuardrailError, redact
    from widepipe.manifest import Manifest, parse_manifest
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
except ModuleNotFoundError as error:  # depends on the host environment
    raise ToolkitMissing(
        "widepipe is not installed, so there is no allowlist, redaction or redirect "
        "confinement to run against. Install the sibling package first: "
        "pip install -e ../widepipe"
    ) from error
except ImportError as error:
    # `from x import name` on a widepipe that renamed or dropped it: wiring drift,
    # caught at import rather than mid-request as an AttributeError.
    raise ToolkitMissing(
        f"widepipe does not expose what this package is wired to ({error}); expected: "
        + "; ".join(REQUIRED_NAMES)
    ) from error


def widepipe_version() -> str:
    """Installed widepipe version, for the doctor CLI."""
    return str(getattr(_widepipe, "__version__", "unknown"))


def _socks_route_report() -> str:
    """How a `.onion` origin would be reached, with proxy credentials masked.

    The doctor prints this dict verbatim, so the value is the route's own masked
    name (`socks5://user:***@host:port`), never the raw variable. The import is
    lazy on purpose: a widepipe that predates the route must not break scraper at
    import time, only report the gap.
    """
    try:
        from widepipe._socks import PROXY_VAR, SocksError, parse_proxy_url
    except ImportError:
        return "unknown (widepipe._socks unavailable)"
    value = os.environ.get(PROXY_VAR, "").strip()
    if not value:
        return "none: direct only, so .onion origins are refused"
    try:
        return parse_proxy_url(value).name
    except SocksError as error:
        return f"{PROXY_VAR} is set but unusable: {error}"


def toolkit_report() -> dict[str, object]:
    """What the seam actually resolved — the doctor prints this verbatim."""
    return {
        "widepipe_version": widepipe_version(),
        "widepipe_file": str(getattr(_widepipe, "__file__", "")) or "(namespace package)",
        "allowlist_default": str(DEFAULT_CONFIG),
        "transport": "widepipe._http.request (redirect-confined)",
        "socks_route": _socks_route_report(),
        "redaction": "widepipe.guardrails.redact",
        "manifest_parser": "widepipe.manifest.parse_manifest",
    }
