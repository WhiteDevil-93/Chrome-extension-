# Confirmed shape contract for external plugins

Status: **confirmed** against `widepipe/seams.py`, pinned by
`tests/adversarial-access/test_shape_contract.py` (8 assertions), and exercised
against the operator plugin in `widepipe/plugins/live_device.py` by
`test_plugin_conformance.py` (7 assertions, **no live calls**). The plugin
described as `plugins/widepipe_cdm_live/` landed at
`widepipe/plugins/live_device.py`; both classes were resolved from that module.
Results below are structural only — no device opened, no challenge signed, no
licence endpoint contacted.

## The three assumptions

### 1. `SignedMessage.keys` — `(KID hex, key hex)` pairs

```python
@dataclass(frozen=True)
class SignedMessage:
    payload: bytes = b""
    keys: tuple[tuple[str, str], ...] = ()
    label: str = ""
```

- `keys` is a **tuple of 2-tuples of `str`**, not a dict, not a list of objects,
  not bytes. `list`/`tuple` of pairs is accepted by the conformance gate, but
  the declared type is `tuple[tuple[str, str], ...]`.
- Both halves are **32-char lowercase-or-uppercase hex** (16 bytes). The KID is
  the bare hex — **no dashes, no `0x`, no UUID object**. `build_plan()` strips
  dashes from the KID before building `--key`, but rejects non-hex key material.
- `payload` is `bytes`; `label` is `str` and is the only field that reaches a log.
- **Empty is valid**: `SignedMessage().keys == ()`. Core checks `keyCount`, not
  truthiness, so a plugin returning no keys produces a zero-key plan rather than
  an exception.

Core hands `keys` straight to `build_plan()`. It never unwraps, derives, or
logs the key hex. `plan.describe()` masks `--key` values.

### 2. `AcquireContext` fields — exactly these eight

```python
@dataclass(frozen=True)
class AcquireContext:
    manifest_url: str
    licence_url: str
    kid: UUID                          # uuid.UUID, not str
    session_headers: dict = {}
    service_certificate: bytes | None = None
    dry_run: bool = True               # fail-safe default
    targets: dict | None = None
    metadata: dict = {}
```

- `kid` is a **`uuid.UUID`**, not hex. The plugin gets the UUID; the hex form
  appears only in `SignedMessage.keys`.
- `licence_url` has **already passed `assert_allowed()`**. It is loopback or an
  explicitly allowlisted dev origin. The plugin does not need to re-check.
- `session_headers` is the operator's own headers, already redacted in every
  core log. The plugin should not log them.
- `service_certificate` is raw bytes fetched by core from an allowlisted URL.
  **Core never parses or verifies it** — certificate use is the plugin's job.
- `dry_run=True` by default. A conformance call must not leave loopback.
- `targets` is the parsed `targets.toml` dict; `metadata` is free-form.
- Defaults are per-instance (`field(default_factory=...)`), not shared.

### 3. `Device.handle` — fully opaque

```python
@dataclass(frozen=True)
class Device:
    handle: Any = None
    label: str = ""
```

- `handle` may be **any object**: a path, a `pywidevine.Device`, a remote id,
  or `None`. Core does exactly one thing with it: nothing.
- Core reads only `device.label` (for the result log) and checks the return is
  not `None`. It never calls a method, accesses an attribute, `str()`s, or
  `repr()`s `handle`. `test_device_handle_accepts_any_object_and_core_never_reads_it`
  pins this with a hostile object that raises on every access.
- `label` should be a short non-secret string; it is passed through `redact()`.
- `CdmProvider.provide()` must raise `NoDeviceConfigured` when unset — **not**
  return `None`, and not return a `Device(handle=None)` placeholder.

## Protocol signatures

```python
@runtime_checkable
class CdmProvider(Protocol):
    def provide(self) -> Device: ...          # no extra args

@runtime_checkable
class LicenceClient(Protocol):
    def acquire(self, challenge: bytes, kid: UUID,
                ctx: AcquireContext) -> SignedMessage: ...
```

Both are `@runtime_checkable`, so `isinstance(obj, CdmProvider)` works. Discovery
instantiates classes with **no arguments** (`obj()`), so a plugin class must be
constructible without required args — or export an already-built instance.

## Running conformance against your plugin

```powershell
cd A:\ablierated-media-downloader\widepipe
$env:WIDEPIPE_CONFORMANCE_PROVIDER = "plugins.live_device:LiveCdmProvider"
$env:WIDEPIPE_CONFORMANCE_CLIENT   = "plugins.live_device:LiveLicenceClient"
C:/Python314/python.exe -m pytest tests/adversarial-access/test_plugin_conformance.py -q
# 7 passed
```

The gate imports **only** those two classes. It checks `isinstance`, signatures,
that `provide()` is fail-closed without the opt-in, that `Device.handle` is never
read, that `AcquireContext` exposes every field the plugin reads, the stub-style
key handoff into `build_plan()`, and that the conformance context cannot reach a
non-loopback origin. It does **not** call `LicenceClient.acquire()` — that would
exercise the CDM path. Key-shape conformance is proven with a canned
`SignedMessage` of exactly the plugin-declared format. CI judges the stub; the
operator plugin is judged locally with the command above. With no plugin
configured the gate skips and core still raises `NoDeviceConfigured` by default.

## Boundary

Core ships no device material and no live licence implementation. Device
provisioning routes documented in an operator's README are that operator's
responsibility; core neither reads nor validates them. See `docs/extending.md`
for the header clause and the warrant.

## Findings from conformance

1. **Assumption 1 holds.** Installed `pywidevine.key.Key` has `kid: UUID` and
   `key: bytes`, so the plugin's `(k.kid.hex(), k.key.hex())` yields the
   required 32-char hex pairs. Verified by reading the installed class.
2. **Assumption 2 holds.** The plugin reads `ctx.licence_url`,
   `ctx.session_headers`, and `ctx.targets`; all are declared fields, plus
   `ctx.dry_run`. The plugin also honours a caller-supplied challenge when it
   parses as a genuine CDM-signed SignedMessage, which is what the harness
   intends for the `challenge` argument.
3. **Assumption 3 holds.** `provide()` returns `Device(handle=<path string>,
   label=<filename>)`; core reads only `.label`. `test_shape_contract.py` pins
   this with a hostile handle object that raises on any attribute access.
4. **Fixed.** The plugin now honours the `challenge` argument when it parses
   as a genuine CDM-signed `SignedMessage` (carries a `msg` field); only
   placeholder bytes are rebuilt from the device. It also consults `ctx.dry_run`: when set, it builds
   the challenge locally (a real readiness probe — the bytes are really signed
   by the device) and returns the empty key set without any network egress or
   licence exchange. Neither breaks the Protocol or key format. The
   conformance gate deliberately never calls `acquire()`.
