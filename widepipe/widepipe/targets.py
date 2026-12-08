"""Target allowlist. Anything not explicitly permitted is refused — including
a live service origin, even if someone pastes it into targets.toml. An allowlist
entry is a scope guardrail, never a grant of entitlement.
"""

from __future__ import annotations

import os
import tomllib
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_CONFIG = Path(__file__).resolve().parent.parent / "targets.toml"


class TargetDenied(RuntimeError):
    """A URL outside the configured scope."""


class RedirectRefused(TargetDenied):
    """A redirect to a destination the allowlist refuses.

    A redirect is an implicit second request, not a new grant: it leaves the
    allowlist the same way an original URL does, so it is refused the same way
    and rendered by the pipeline and CLI as a classified denial, not a
    transport error.
    """


def redirect_allower(targets):
    """Predicate for request(): the same allowlist the caller applies to the
    initial URL. Non-allowlisted redirects are refused, failing closed."""
    def _allowed(url: str) -> bool:
        try:
            assert_allowed(url, targets)
            return True
        except TargetDenied:
            return False
    return _allowed


def _merge(base: dict, override: dict) -> dict:
    """Merge tables recursively; an override leaf replaces the base leaf.

    Arrays are leaves on purpose: a local file that redefines [[dev]] is
    saying "these are the dev entries", not "append to the tracked ones".
    """
    merged = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def load_targets(path: str | Path | None = None) -> dict:
    config_path = Path(path) if path else DEFAULT_CONFIG
    with open(config_path, "rb") as handle:
        cfg = tomllib.load(handle)
    # Operator-local overlay: credentials and machine paths stay out of the
    # tracked config. The overlay sits beside whatever file was loaded.
    local = config_path.parent / "targets.local.toml"
    if local.is_file():
        with open(local, "rb") as handle:
            cfg = _merge(cfg, tomllib.load(handle))
    return cfg


def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()


def assert_allowed(url: str, targets: dict | None = None) -> str:
    """Return the normalised origin, or raise TargetDenied.

    Loopback mock servers are always permitted. A non-loopback dev host needs
    both an explicit [[dev]] entry AND the opt-in environment flag. Hosts in
    [deny] are refused unconditionally.
    """
    cfg = targets if targets is not None else load_targets()
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    if not host or parsed.scheme not in ("http", "https"):
        raise TargetDenied(f"unsupported target: {redact_target(url)}")

    denied = {h.lower() for h in cfg.get("deny", {}).get("hosts", [])}
    if host in denied:
        raise TargetDenied(f"target explicitly denied: {host}")

    # M-47: a port-pinned loopback entry ("localhost:8080") matches only that
    # netloc; a bare host still matches any port. The bare spelling is a
    # documented boundary, not an oversight: loopback is the operator's own
    # machine, and pinning is opt-in per entry.
    loopback = [str(h).lower() for h in cfg.get("allow", {}).get("loopback", [])]
    if host in loopback or parsed.netloc.lower() in loopback:
        return f"{parsed.scheme}://{parsed.netloc}"

    dev = {d.get("host", "").lower() for d in cfg.get("dev", [])}
    if host not in dev:
        raise TargetDenied(
            f"target not in allowlist: {host}. Live third-party service origins "
            "are out of scope; add only origins you own under [[dev]]."
        )

    env = cfg.get("allow", {}).get("dev_opt_in_env", "WIDEPIPE_ALLOW_DEV_TARGETS")
    if os.environ.get(env) != "1":
        raise TargetDenied(f"dev target {host} requires {env}=1")
    return f"{parsed.scheme}://{parsed.netloc}"


def redact_target(url: str) -> str:
    """Keep host and path, drop query strings (signed URLs live there)."""
    parsed = urlsplit(url)
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"


def auth_required_for(origin: str, targets: dict | None = None) -> bool:
    """Whether this origin demands a session credential.

    Per-target [[dev]] entries override the global [auth].required default.

    Fail closed: anything unrecognized stays required.
    """
    cfg = targets if targets is not None else load_targets()
    host = (urlsplit(origin).hostname or "").lower()
    if not host:
        return True
    for entry in cfg.get("dev", []) or []:
        if isinstance(entry, dict) and (entry.get("host") or "").lower() == host:
            return bool(entry.get("auth_required", True))
    return bool((cfg.get("auth", {}) or {}).get("required", True))
