"""Plugin discovery — setuptools entry points + TOML-declared local paths.

Resolution order (first hit wins):
  1. explicit CLI override (--provider / --licence-client; accepts
     module:attribute, a [plugins] entry name, or an entry-point name)
  2. entry points in groups `widepipe.cdm_provider` / `widepipe.licence_client`
  3. a local module path declared in targets.toml under [plugins]

Nothing is auto-enabled. With no registration the pipeline raises
NoDeviceConfigured / NoLicenceClientConfigured at the seam. Dropping in an
implementation requires zero commits to the core package.
"""

from __future__ import annotations

import importlib
import importlib.metadata
import importlib.util
import sys
from pathlib import Path
from typing import Any

from .seams import (
    CdmProvider,
    Executor,
    LicenceClient,
    NoDeviceConfigured,
    NoExecutorConfigured,
    NoLicenceClientConfigured,
    PluginError,
)

PROVIDER_GROUP = "widepipe.cdm_provider"
CLIENT_GROUP = "widepipe.licence_client"
EXECUTOR_GROUP = "widepipe.executor"

_GROUPS = {
    "provider": PROVIDER_GROUP,
    "licence_client": CLIENT_GROUP,
    "executor": EXECUTOR_GROUP,
}
_ATTRIBUTES = {
    "provider": "PROVIDER",
    "licence_client": "LICENCE_CLIENT",
    "executor": "EXECUTOR",
}
_PROTOCOLS = {
    "provider": CdmProvider,
    "licence_client": LicenceClient,
    "executor": Executor,
}


def _entry_points(group: str) -> list:
    try:
        found = importlib.metadata.entry_points()
        if hasattr(found, "select"):
            return list(found.select(group=group))
        return list(found.get(group, []))  # older API
    except Exception as error:
        raise PluginError(f"entry point discovery failed for {group}: {error}") from error


def _load_object(reference: str) -> Any:
    """Load `module:attribute` and instantiate classes."""
    if ":" not in reference:
        raise PluginError(f"plugin reference must be module:attribute, got {reference!r}")
    module_name, _, attribute = reference.partition(":")
    try:
        module = importlib.import_module(module_name)
    except ImportError as error:
        raise PluginError(f"cannot import plugin module {module_name}: {error}") from error
    obj = getattr(module, attribute, None)
    if obj is None:
        raise PluginError(f"{reference} does not exist")
    return obj() if isinstance(obj, type) else obj


def _load_local_module(path: str, targets_path: str | Path | None) -> Any:
    """Load a module from a TOML-declared path, rooted at the config file.

    The resolved file must live under the widepipe root (or an explicit
    [plugins] root). Arbitrary absolute paths are refused so a stray TOML edit
    cannot import from anywhere on the machine.
    """
    raw = Path(path)
    if raw.is_absolute():
        raise PluginError(f"local plugin path must be relative, got {path!r}")
    base = Path(targets_path).resolve().parent if targets_path else Path(__file__).resolve().parent.parent
    resolved = (base / raw).resolve()
    if not resolved.is_relative_to(base):
        raise PluginError(f"local plugin path escapes the config root: {path!r}")
    if not resolved.is_file():
        raise PluginError(f"local plugin file not found: {resolved}")
    name = f"widepipe_local_plugin_{abs(hash(str(resolved)))}"
    spec = importlib.util.spec_from_file_location(name, resolved)
    if spec is None or spec.loader is None:
        raise PluginError(f"cannot load local plugin: {resolved}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _instantiate(module_or_object: Any, attribute: str, protocol: type) -> Any:
    if hasattr(module_or_object, attribute):
        obj = getattr(module_or_object, attribute)
    else:
        obj = module_or_object
    # Instantiate BEFORE the conformance check: a runtime_checkable Protocol
    # sees an unbound method on a class and would otherwise accept the class
    # itself, leaving the caller with a TypeError at provide()/acquire().
    if isinstance(obj, type):
        obj = obj()
    if not isinstance(obj, protocol):
        raise PluginError(
            f"plugin does not satisfy the {protocol.__name__} Protocol "
            "(missing provide() / acquire())"
        )
    return obj


def discover(kind: str, targets: dict, override: str | None = None,
             targets_path: str | Path | None = None,
             *, group: str | None = None,
             entry_points: list | None = None) -> Any | None:
    """Return a plugin instance, or None when nothing is registered."""
    if kind not in _GROUPS:
        raise PluginError(f"unknown plugin kind {kind!r}; expected one of {sorted(_GROUPS)}")
    group = group or _GROUPS[kind]
    attribute = _ATTRIBUTES[kind]
    protocol = _PROTOCOLS[kind]

    if override:
        if override.lower() in ("none", "off", ""):
            return None
        if ":" in override or "." in override:
            return _instantiate(_load_object(override), attribute, protocol)
        # Bare token: resolve through the [plugins] table first, then through
        # the entry-point group. Fail closed with the three valid spellings.
        plugins = targets.get("plugins", {}) or {}
        raw = plugins.get(override)
        if raw is not None:
            if ":" in raw:
                return _instantiate(_load_object(raw), attribute, protocol)
            return _instantiate(_load_local_module(raw, targets_path), attribute, protocol)
        eps = entry_points if entry_points is not None else _entry_points(group)
        for ep in eps:
            if getattr(ep, "name", None) == override:
                return _instantiate(ep.load(), attribute, protocol)
        raise PluginError(
            "plugin reference must be module:attribute, a [plugins] key, or an "
            f"entry-point name, got {override!r}"
        )

    plugins = targets.get("plugins", {}) or {}
    decl = plugins.get(f"{kind}_entry_point")
    if decl:
        return _instantiate(_load_object(decl), attribute, protocol)

    local = plugins.get(f"{kind}_path")
    if local:
        return _instantiate(_load_local_module(local, targets_path), attribute, protocol)

    for ep in (entry_points if entry_points is not None else _entry_points(group)):
        # Fail closed on a broken or non-conforming plugin. Silently skipping
        # it would turn a configuration mistake into "nothing registered".
        return _instantiate(ep.load(), attribute, protocol)
    return None


def resolve(kind: str, targets: dict, override: str | None = None,
            targets_path: str | Path | None = None,
            entry_points: list | None = None) -> Any:
    """Resolve and fail closed. The acquire pipeline calls only this."""
    obj = discover(kind, targets, override, targets_path, entry_points=entry_points)
    if obj is None:
        if kind == "provider":
            raise NoDeviceConfigured(
                "no CdmProvider registered — refusing to acquire. Supply one via "
                "--provider, [plugins].provider_entry_point, [plugins].provider_path, "
                "or a widepipe.cdm_provider entry point. Core ships no device material."
            )
        if kind == "executor":
            raise NoExecutorConfigured(
                "no Executor registered — --execute refused. Plan construction is "
                "the default; supply an executor via --executor, "
                "[plugins].executor_path, or a widepipe.executor entry point to run "
                "the mp4decrypt/ffmpeg commands."
            )
        raise NoLicenceClientConfigured(
            "no LicenceClient registered — refusing to acquire. Supply one via "
            "--licence-client, [plugins].licence_client_entry_point, "
            "[plugins].licence_client_path, or a widepipe.licence_client entry point."
        )
    return obj
