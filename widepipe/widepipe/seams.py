"""Plugin seams.

These two Protocols are the entire contract between widepipe's core and any
operator-supplied implementation. Core defines the shape, discovery, and the
fail-closed behaviour; it never constructs a device, never signs a challenge,
never unwraps a content key, and never imports a CDM library.

An implementation that satisfies these Protocols is supplied by the operator
under their own warrant. See docs/extending.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable
from uuid import UUID


class NoDeviceConfigured(RuntimeError):
    """No CdmProvider was registered. The acquire pipeline stops here."""


class NoLicenceClientConfigured(RuntimeError):
    """No LicenceClient was registered. The acquire pipeline stops here."""


class NoExecutorConfigured(NotImplementedError):
    """No Executor was registered while execution was requested.

    Plan construction is the default. Execution is a separate opt-in, and the
    message names every way to register an implementation.
    """


class PluginError(RuntimeError):
    """A plugin failed to load, or does not satisfy its Protocol."""


@dataclass(frozen=True)
class Device:
    """Opaque device handle. Core never populates key material.

    `handle` is whatever the plugin needs (a path, an object, a remote id).
    Core only checks that a provider returned one; it never reads it.
    """
    handle: Any = None
    label: str = ""


@dataclass(frozen=True)
class SignedMessage:
    """Opaque signed licence reply from a plugin.

    `keys` is a sequence of (KID hex, key hex) pairs used for the key-handoff
    accounting. Core passes them to the mux wrapper but never logs the key hex
    and never writes it outside a TemporaryDirectory.
    """
    payload: bytes = b""
    keys: tuple[tuple[str, str], ...] = ()
    label: str = ""


@dataclass(frozen=True)
class AcquireContext:
    """Everything a plugin is given. Nothing else crosses the seam."""
    manifest_url: str
    licence_url: str
    kid: UUID
    session_headers: dict = field(default_factory=dict)
    service_certificate: bytes | None = None
    dry_run: bool = True
    targets: dict | None = None
    metadata: dict = field(default_factory=dict)


@dataclass(frozen=True)
class ExecutionResult:
    """What an Executor reports after running (or refusing) the mux plan."""
    ok: bool
    output: str = ""
    steps: tuple[str, ...] = ()
    reason: str = ""


@runtime_checkable
class CdmProvider(Protocol):
    """Supplies an operator-owned device handle.

    Must raise NoDeviceConfigured when no device is configured. Core does not
    provision, extract, or generate device material of any kind.
    """
    def provide(self) -> Device: ...


@runtime_checkable
class LicenceClient(Protocol):
    """Turns a challenge into an opaque SignedMessage.

    `challenge` is supplied by the caller. Core does not construct a Widevine
    challenge. `ctx` carries the KID, the allowlisted licence URL, session
    headers, and optional service certificate.
    """
    def acquire(self, challenge: bytes, kid: UUID,
                ctx: AcquireContext) -> SignedMessage: ...


@runtime_checkable
class Executor(Protocol):
    """Runs a constructed mux plan. Core judges, the operator executes.

    `plan` is the core MuxPlan: `decrypt_argv`, `mux_argv`, `workdir`, and
    `dry_run` ("commands constructed, not executed"). Implementations mask key
    material in every log line and remove `workdir` when they own it.
    """
    def execute(self, plan, keys: list, ctx: AcquireContext) -> ExecutionResult: ...


# Backwards-compatible name for the mock implementation's error type.
__all__ = [
    "NoDeviceConfigured", "NoLicenceClientConfigured", "NoExecutorConfigured",
    "PluginError", "Device", "SignedMessage", "AcquireContext",
    "ExecutionResult", "CdmProvider", "LicenceClient", "Executor",
]
