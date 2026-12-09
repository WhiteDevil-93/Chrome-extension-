# Extending widepipe

## The boundary, in one place

**Core does not ship device material or a live licence implementation —
operators supply plugins under their own warrant.**

widepipe core contains:

- two `typing.Protocol` seams (`CdmProvider`, `LicenceClient`);
- discovery (setuptools entry points + TOML-declared local module paths + CLI override);
- everything upstream (target allowlist, session bootstrap, manifest parse, PSSH/KID extraction, licence-URL templating, service-certificate fetch) and downstream (key-handoff accounting, `mp4decrypt`/`ffmpeg` command building, `TemporaryDirectory` cleanup, dry-run reporting);
- a mock licence client used by the regression harness, with **synthetic** keys.

widepipe core does **not** contain, and no test asserts otherwise:

- CDM/device provisioning, extraction, or `.wvd` generation;
- a Widevine challenge builder, signature, or service-certificate verifier;
- content-key unwrapping or decryption;
- any import of `pywidevine` or a CDM library;
- a licence exchange with a live third-party service.

With no provider registered, `widepipe acquire` raises `NoDeviceConfigured` at
the seam and stops. Nothing is auto-enabled.

## Header clause

Every plugin and every adapter built against these interfaces must carry the
package header clause verbatim:

> Personal/offline authorized testing only; no redistribution of decrypted output.
> Operator warrants entitlement for configured targets. Core ships no device material
> and no live licence implementation.

An entitlement (a paid subscription, a valid session, a licence issued to that
session) is not by itself authorisation to circumvent an access control. The
operator warrants both their ToS standing and their local-law posture; core
asserts neither in code nor in tests. An allowlist entry is a scope guardrail,
never a grant of entitlement.

## Current engines

| Engine | Status | Needs |
|---|---|---|
| Widevine (`plugins/live_device.py`) | banked; fixture-green and public UAT proxy validated | an operator `.wvd`, `WIDEPIPE_WVD_PATH` |
| ClearKey (`plugins/licence_clearkey.py`) | live-validated on JustFor.Fans 2026-12-09 | session Cookie + `x-csrf-token`; no device |
| Executor (`plugins/mp4decrypt_executor.py`) | runs the constructed plan | `WIDEPIPE_EXECUTE=1`, mp4decrypt + ffmpeg |
| Lane 3-widepipe (`hub/hub/lanes/lane3_widepipe.py`) | DRM candidates from the extension | hub `widepipe` engine config + session headers; hub downloads segments with `widepipe_segments.py` when the extension has not pre-saved `metadata.encryptedInput` (the fast path) |

## The interfaces

```python
from typing import Protocol, runtime_checkable
from uuid import UUID
from widepipe.seams import (
    Device, SignedMessage, AcquireContext,
    NoDeviceConfigured, NoLicenceClientConfigured,
)

@runtime_checkable
class CdmProvider(Protocol):
    def provide(self) -> Device: ...
    # raise NoDeviceConfigured when unset

@runtime_checkable
class LicenceClient(Protocol):
    def acquire(self, challenge: bytes, kid: UUID,
                ctx: AcquireContext) -> SignedMessage: ...
```

`Device.handle` is opaque — core only checks that a device was returned and
never reads it. `SignedMessage.keys` is a sequence of `(KID hex, key hex)`
pairs used for key-handoff accounting; the key hex is never logged and never
written outside a `TemporaryDirectory`. `challenge` is supplied by the caller;
core does not construct one.

`AcquireContext` carries `manifest_url`, `licence_url`, `kid`,
`session_headers`, `service_certificate`, `dry_run`, `targets`, and `metadata`.
The `licence_url` has already passed `assert_allowed()`.

## Registering an implementation

Three routes, all zero-commit to core:

**1. Setuptools entry point** — declare in your own distribution:

```toml
[project.entry-points."widepipe.cdm_provider"]
mine = "my_package.cdm:MyProvider"

[project.entry-points."widepipe.licence_client"]
mine = "my_package.licence:MyClient"
```

The object may be a class (instantiated with no args) or an instance, and must
satisfy the Protocol (`provide()` / `acquire()`). `discover()` checks this with
`isinstance()` because both Protocols are `@runtime_checkable`.

**2. TOML-declared local path** — in `targets.toml`:

```toml
[plugins]
provider_path = "plugins/provider.py"
licence_client_path = "plugins/client.py"
```

Paths are resolved relative to `targets.toml`, must stay under its directory,
and must export `PROVIDER` / `LICENCE_CLIENT` (or be a single object satisfying
the Protocol). Arbitrary absolute paths are refused.

**3. CLI override**:

```powershell
widepipe acquire https://127.0.0.1:PORT/manifest.mpd `
  --provider my_package.cdm:MyProvider `
  --licence-client my_package.licence:MyClient
```

Resolution order: CLI override → `[plugins].*_entry_point` →
`[plugins].*_path` → installed entry points. `none` explicitly disables a
seam, which is how "nothing registered" is tested.

**Bare-name CLI aliases.** When the CLI value contains neither `:` nor `.`, it is
resolved as a `[plugins]` table entry first, then as a registered entry-point
group member, before failing with a `PluginError` listing the accepted
forms. E.g. `--provider live` resolves via `[plugins] live = "plugins/live_device.py"`
— which itself resolves to the local path. Non-override resolution is unchanged.

## Licence URL templating

`[licence].url_template` is a plain `str.format()` over a small allowlist of
fields — `{kid}`, `{kid_hex}`, `{manifest_url}`, `{origin}`, `{session_id}`.
Expressions and attribute access are rejected before formatting, and the
rendered URL still has to pass `assert_allowed()`. Leave it empty to use the
manifest's declared licence URL. `[licence].service_certificate_url` triggers a
plain allowlisted GET; core passes the bytes through `AcquireContext` and never
parses or verifies them.

## Plan construction and execution

`widepipe acquire` builds the `mp4decrypt` and `ffmpeg` command lines by
default, records `keyCount` and the KIDs, and returns a plan — no subprocess
runs, no key hex is logged. `--no-dry-run` turns the *licence* exchange live;
it does not execute the plan. A plan's `dryRun` therefore means "commands
constructed, not executed": it stays true even in a live run that fetched real
keys, because core never spawns a subprocess.

Execution is a separate, explicit seam. `Executor.execute(plan, keys, ctx)`
returns an `ExecutionResult`; `--execute` refuses unless both
`WIDEPIPE_EXECUTE=1` and `WIDEPIPE_ENABLE_LIVE_PATH=1` are set, and with no
executor registered it raises `NoExecutorConfigured` (a `NotImplementedError`)
naming the registration routes. The shipped operator implementation is
`plugins/mp4decrypt_executor.py`: it runs the plan's commands with
`shell=False`, masks key hex in every step and stderr tail, and removes the
plan's workdir on success and failure unless the output lives inside it.
`--input` names the encrypted media the plan decrypts; `--output` is the
placement the hub passes. The mock path (`widepipe run`) stays the default
regression path and never leaves loopback.

## CI

`tests/adversarial-access/test_plugins.py`, `test_pssh.py`, `test_acquire.py`,
`test_decrypt.py`, and `test_boundary.py` use `stub_plugins.py`, which returns
canned `SignedMessage` fixtures. They prove discovery through all three routes,
the `NoDeviceConfigured` stop, KID extraction from MP4/DASH/HLS, licence-URL
templating, key handoff to the mux plan, dry-run accounting, temp-dir cleanup,
and that core contains no device material or CDM import. A real implementation
is a drop-in judged by these same assertions.

### Loopback-green is a partial certificate

Loopback-green certifies modeled surfaces only; unmodeled surfaces (redirects,
redirects' headers, content negotiation) require explicit harness coverage.
The plain loopback fixture never issues a redirect and never varies the
`Content-Type` it receives, so a bug that only manifests on a `Location:` hop or
an untyped body cannot be seen there. `test_redirect_confinement.py` exists
precisely to pin the redirect behaviour the plain loopback world never
distinguishes from correct behaviour.
