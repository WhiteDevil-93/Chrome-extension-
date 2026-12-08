"""CI-only stub plugins. Canned fixtures, no device material, no cryptography.

Loaded through [plugins].provider_path / licence_client_path in targets.toml,
or through the widepipe.cdm_provider / widepipe.licence_client entry points.
These prove the plugin path; they are not an implementation.
"""

from __future__ import annotations

from widepipe.seams import (
    AcquireContext,
    Device,
    ExecutionResult,
    NoDeviceConfigured,
    SignedMessage,
)

STUB_KEY = "00112233445566778899aabbccddeeff"
STUB_KEY_2 = "ffeeddccbbaa99887766554433221100"


class StubCdmProvider:
    label = "stub-provider"

    def __init__(self, configured: bool = True):
        self.configured = configured

    def provide(self) -> Device:
        if not self.configured:
            raise NoDeviceConfigured("stub provider deliberately unconfigured")
        return Device(handle="synthetic-device-handle", label=self.label)


class StubLicenceClient:
    label = "stub-licence-client"

    def __init__(self):
        self.calls = []

    def acquire(self, challenge: bytes, kid, ctx: AcquireContext) -> SignedMessage:
        self.calls.append({"kid": str(kid), "url": ctx.licence_url,
                           "dryRun": ctx.dry_run, "cert": bool(ctx.service_certificate)})
        if not challenge:
            raise ValueError("empty challenge")
        return SignedMessage(
            payload=b"canned-signed-message",
            keys=((kid.hex, STUB_KEY), (kid.hex, STUB_KEY_2)),
            label="stub-signed-message",
        )


class StubExecutor:
    label = "stub-executor"

    def __init__(self):
        self.calls = []

    def execute(self, plan, keys: list, ctx: AcquireContext) -> ExecutionResult:
        self.calls.append({"plan": plan, "keys": list(keys)})
        output = str((ctx.metadata or {}).get("output_path", ""))
        return ExecutionResult(
            ok=True, output=output,
            steps=("stub: exit=0",), reason="",
        )


# Discovery by attribute in a local module, or by entry point object.
PROVIDER = StubCdmProvider()
LICENCE_CLIENT = StubLicenceClient()
EXECUTOR = StubExecutor()
