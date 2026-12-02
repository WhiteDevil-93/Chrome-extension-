# Community Widevine device blobs

Two `.wvd` files pulled from public repos, kept here so the option has something
to point at. **Neither is trusted for licence issuance** — see the measured
status below. Both parse and build challenges; nothing about them has been
verified by a licence server issuing real keys. A fresh `.wvd` is the practical
fix if either is missing; the fixture below is for exercising the pipeline,
not for vouching for the blobs.

`keys/*.wvd` is in `.gitignore`: the blobs are credentials, not source. A fresh
clone therefore starts with this README and no device — point Options → Widevine
Device Blob at your own file, or fetch one of the two below.

| File | Source | Type | Device system id | Repo last pushed |
|---|---|---|---|---|
| `community-android-generic-L3.wvd` | `medvm/widevine_keys` `cdm/devices/android_generic` | Android L3 | 4464 | 2023-01-14 |
| `sony-L1.wvd` | `TDenisM/widevinedump` `pywidevine/cdm/devices/sony_lvl1` | Android L1 | 4149 | 2021-12-28 |
| `chrome-<crc>_L3.wvd` (fresh) | operator keydump — local unpacked CDM-dump extension, browser route | Chrome L3 | _(fill after build)_ | _ |

### Per-blob verdicts (three clauses, always)

- `community-android-generic-L3.wvd`: fixture-passed 2026-12-02; cwip: non-decisive; not cleared for live authorisation.
- `sony-L1.wvd`: fixture-passed 2026-12-02; cwip: non-decisive; not cleared for live authorisation.
- `chrome-<crc>_L3.wvd` (fresh): fixture-passed <date>; cwip: <verdict>; cleared-for-operator-personal-use.

## Status: fixture green (local + docker), cwip non-decisive — do not read as key material

**Fixture-passed 2026-12-02 (local and docker).** Both blobs pass the fixture:

- Local loopback fixture (`fixtures/licence_fixture.py` on 127.0.0.1:14431) —
  community → HTTP 200, 391-byte synthetic licence; sony → HTTP 200, 391-byte
  synthetic licence; CLI `getkeys` passes for both.
- Docker fixture (`fixtures/docker-compose.yml`, port 14435) — same cells:
  community → 200, 409-byte synthetic licence; sony → 200, 409-byte synthetic
  licence; Pong route returns 200 from outside the container; `ps` reports
  `healthy`. No fresh cwip run — cwip is non-decisive (below).
- CLI live cells against the docker fixture (2026-12-02): community blob
  `ok: true`, dry-run `ok: true` (dryRun, keyCount 0), sony blob `ok: true`;
  rejected target port 14499 → classified refusal, `ok: false`, exit 1.
- End-to-end re-run (2026-12-02, widepipe handoff): full four-cell matrix
  green against the docker fixture on host port 14435 — cells 1/2 through
  the plugin's own live-exchange path (200, `parse_license` clean, 1 CONTENT
  key, 32-hex pairs, kid match), cell 3 CLI dry-run (keyCount 0) + live
  (keyCount 1, mux plan), cell 4 bad-session → 401/403 `entitlement-denied`
  classified refusal (`SessionError`), exit 1, zero stderr.
  See `fixtures/README.md` for the state record and the
  port-drift note (14431 is the container-side/local port).

**cwip / external reference — non-decisive (2026-12-02, not re-probed).** The
cwip shaka proxy keeps refusing all cells identically: the refusal body is
**15-byte plain ASCII `INVALID_REQUEST`**, not a signed Widevine `SignedMessage`
ERROR carrying a device-revocation code. So cwip never accepts these blobs as
keys — it is a refusal-with-no-cause, not a device-validity verdict. Do not
read the fixture-green result above as a cwip pass.

**Not trusted.** The blobs are community/public-commit material; the
fixture-passed verdict proves the pipeline (challenge → POST → parse → mux plan),
never the blobs' real licence capacity. Do not reuse them as the reference
against `cwip-shaka-proxy.appspot.com` expecting acceptance.

| For a future you need to remember the deciding level | Detail |
|---|---|
| Fixture (pipeline) | green for both blobs today, local + docker |
| cwip (external target) | `INVALID_REQUEST`, never 200 in this session |
| keydump | android route attempted 2026-12-02 (`tools/wvdump`, emulator-5554, `--reprovision`): argued — HAL restarted, Frida hooks live (81 fns), zero identity signals because no protected-content playback happened during the ~45 s window; no `.wvd` produced. Operator tap required mid-run; retry only with a PLAYBACK |

| Cell | Result |
|---|---|
| pywidevine, community blob, privacy off, challenge as **1993 bytes** | POST → `500 INVALID_REQUEST` |
| pywidevine, community blob, privacy on, challenge as **1994 bytes** | POST → `500 INVALID_REQUEST` |
| pywidevine, sony blob, both privacy modes, challenge as **2064 bytes** | POST → `500 INVALID_REQUEST` |
| Extension JS builder, both blobs, same PSSH | community 2027 / sony 2097 → `500 INVALID_REQUEST` |
| curl garbage body as control | `500 INVALID_REQUEST` |
| Local loopback fixture (any builder), community blob | HTTP 200, 391-byte synthetic licence |
| Local loopback fixture, sony blob | HTTP 200, 391-byte synthetic licence |
| Docker fixture, community blob | HTTP 200, 409-byte synthetic licence |
| Docker fixture, sony blob | HTTP 200, 409-byte synthetic licence |

**Caveat.** The fixture's licence is synthetic and proves the pipeline, not
key material. The 500-cell decode in `.tmp-probe/bisect_500.py` confirms the
proxy verdict is not a signed error body; the honest reading is that the proxy
receives well-formed challenges and answers an ASCII message.

## What was checked before trusting them

- Inert formats: one PEM RSA key, one protobuf `ClientIdentification`. No
  executable payload, nothing runs.
- The certificate's public key matches the private key shipped beside it, in both
  files. A fabricated or spliced blob fails that.
- Certificate signatures are present and 256 bytes.
- Source repos: 548 and 229 stars with 192 and 150 forks, but old.
- The JS builder path was actually executed end to end (`post_js.mjs`,
  `js_builder2.mjs`); both blobs roundtrip and serialize — 500s on the proxy,
  and the same 500s a pywidevine-built challenge produces.

## Raising confidence further

Fetch from the repo, not a mirror, and pin the commit. The device is a
credential: whoever holds it can request keys as that device.

Rebuild from source rather than trusting a supplied `.wvd`:

```
pywidevine create-device -t CHROME -l 3 -k keys\dump\private_key.pem -c keys\dump\client_id.bin -o keys\
```

(Verified against pywidevine 1.9.0: the entry point is the console script
`pywidevine` — there is no `pywidevine.__main__`, so `python -m pywidevine`
fails. `-t` is `[chrome|android]`, `-l` is `1..3`, and `-k` (RSA private key,
PEM or DER) plus `-c` (ClientIdentification blob) are both required; `-v` (VMP
blob) and `-o` (output file or directory) are optional. On this box the
console script lives at
`C:/Users/anon3/AppData/Roaming/Python/Python314/Scripts/pywidevine.exe`. A fresh
CHROME L3 device is the browser-route keydump: dump `private_key.pem` and
`client_id.bin` from a local unpacked CDM-dump extension into `keys/dump/`
(gitignored), then run the command above.)

Then `pywidevine test out.wvd` — `INVALID_LICENSE_CHALLENGE` means the
proxy is refuse-on-shape; `ACCESS_DENIED` would mean device-side revocation;
as measured, the proxy refuses with `INVALID_REQUEST` for both blobs identically
(15-byte plain ASCII, not a signed Widevine ERROR body), so both failure modes
need a fresh `pywidevine create-device` run. Note re-authoring against a
freshly-created blob is not a certainty here: no fresh-device cell was run,
and the 500 pattern is uniform across the two most independent constructions
(pywidevine and the JS builder), which is the evidence-weighted reading.

The local fixture is green today for both blobs (see status table). The docker
fixture in `fixtures/docker-compose.yml` is the equivalent spun-up target
(Pong + 200s, `healthy`); this makes it the repo's acceptance target for the
pipeline and the CI smoke-test, not yet a cwip-facing pass. Until it runs, the
honest acceptance target is the local fixture; the docker variant is the
second, fully-provisioned one.
