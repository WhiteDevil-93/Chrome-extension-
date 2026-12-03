# widepipe

Authorized access-control regression harness for the Ablierated toolchain.

**Scope notice:** personal/offline authorized testing only; no redistribution of
decrypted output. This package does **not** extract Widevine/CDM device
credentials from a browser or device, does **not** implement Widevine
cryptography, and does **not** perform a licence exchange or decryption against
a live third-party service. A subscription authorises playback — it does not by
itself authorise circumvention of access controls.

The pipeline fails closed: **no valid session, no download.**

## Install

```powershell
cd A:\ablierated-media-downloader\widepipe
C:/Python314/python.exe -m pip install -e ".[test]"
C:/Python314/python.exe -m pytest tests/adversarial-access -q
```

Or run the tests without installing (the suite inserts the package root on
`sys.path`).

## Layout

```
widepipe/
  pyproject.toml          installable package
  targets.toml            allowlist: loopback only by default
  widepipe/
    __init__.py           scope / non-redistribution header
    targets.py            allowlist enforcement (deny wins, dev needs opt-in)
    guardrails.py         opt-in gate, log redaction
    classify.py           401/403 vs 429 vs 404 vs 410 vs payload mismatch
    session.py            entitlement bootstrap; abort on denial
    manifest.py           MPD/HLS parse (no fetch, no enumeration)
    licence.py            protocol discipline against a MOCK licence server
    media_naming.py       container sniffing (mpegts / mp4 / fMP4 fragment)
    muxer.py              clear-segment mux; refuses init-less fMP4
    pipeline.py           orchestration, fails closed at every stage
  tests/adversarial-access/
    conftest.py           local mock gate, replay-detection licence, decoy
    test_entitlement.py   no-session / 403 / 429 / happy path
    test_replay.py        single-use nonce, classification invariants
    test_allowlist.py     foreign origin refusal, dev opt-in, redaction
    test_leak_decoy.py    zero requests to decoy, no raw creds in logs
    test_manifest_mux.py  live-stream refusal, fMP4 guard, empty body
    test_guardrails.py    header notice, no CDM path, no browser-profile read
    test_socks_transport.py  SOCKS5 handshake, .onion routing, loopback never proxied
```

## What the harness asserts

- 401/403 → abort, never escalate into another account's content.
- 429 → distinct rate-limit path, no retry storm, no mislabelled denial.
- 404 → missing resource, **not** proof of an expired signature; 410 → re-resolve.
- 200 + `text/html` → payload mismatch, a different instrument, not a terminal fail.
- A replayed licence nonce → 403; a licence without the operator's session → 403.
- Nothing is ever sent to the decoy endpoint; request logs contain no raw cookies.
- Live third-party origins are refused even when named in a subscription context.
- A fragmented MP4 without its init segment is refused rather than remuxed.

## Adding a dev target you own

Add `[[dev]] host = "staging.internal.example"` to `targets.toml` and set
`WIDEPIPE_ALLOW_DEV_TARGETS=1`. Do not add a live service origin. An allowlist
entry is a scope guardrail, never a grant of entitlement.

## Reaching a `.onion` origin

A `.onion` name resolves only inside Tor, so set `WIDEPIPE_SOCKS_PROXY` to a SOCKS5
endpoint — `socks5h://127.0.0.1:9150` for Tor Browser, `socks5h://127.0.0.1:9050` for a
tor daemon. `socks5://` and `socks5h://` are both accepted and both always hand the
hostname to the proxy (ATYP 0x03), so nothing resolves it locally. Every request log
record gains a `via` key naming the route: `direct`, or the proxy's masked name.
Loopback hosts are never proxied regardless of the variable. A `.onion` origin still
needs its own allowlist entry and `WIDEPIPE_ALLOW_DEV_TARGETS=1` — the route is a
transport, not a grant. TLS over the tunnel issues a real `CONNECT`; the handshake
itself is not exercised end to end, as the suite has no certificate fixture.

## Deliberately absent

CDM credential extraction from installed browsers/devices, Widevine challenge
signing, content-key unwrapping, and any licence exchange with a live service.
Those are not test doubles — they change the nature of the tool. The mock
licence server uses locally generated synthetic key material only.
