# Community Widevine device blobs

Two `.wvd` files pulled from public repos, kept here so the option has something
to point at. **Neither currently gets keys past a licence server** — see below.

`keys/*.wvd` is in `.gitignore`: the blobs are credentials, not source. A fresh
clone therefore starts with this README and no device — point Options → Widevine
Device Blob at your own file, or fetch one of the two below. If you would rather
the repo ship them, drop the ignore rule, but read "Raising confidence further"
first: a blob that has been passed around is one others are using too.

| File | Source | Type | Device system id | Repo last pushed |
|---|---|---|---|---|
| `community-android-generic-L3.wvd` | `medvm/widevine_keys` `cdm/devices/android_generic` | Android L3 | 4464 | 2023-01-14 |
| `sony-L1.wvd` | `TDenisM/widevinedump` `pywidevine/cdm/devices/sony_lvl1` | Android L1 | 4149 | 2021-12-28 |

## Status: parsed, but refused

Both build valid challenges. `cwip-shaka-proxy.appspot.com/no_auth` answers
`ACCESS_DENIED` for both — and so does pywidevine's own client with the same
files, so the refusal is the device, not this code. Both repos are stale, so the
devices are most likely revoked. Treat these as a starting point, not a solution.

## What was checked before trusting them

- Inert formats: one PEM RSA key, one protobuf `ClientIdentification`. No
  executable payload, nothing runs.
- The certificate's public key matches the private key shipped beside it, in both
  files. A fabricated or spliced blob fails that.
- Certificate signatures are present and 256 bytes.
- Source repos: 548 and 229 stars with 192 and 150 forks, but old.

## Raising confidence further

Fetch from the repo, not a mirror or a forum attachment, and pin the commit. The
device is a credential: whoever holds it can request keys as that device, and a
blob that has been passed around is a blob others are also using.

Rebuild from source rather than trusting a supplied `.wvd`:

```
pywidevine create-device -t android -l 3 -k device_private_key -c device_client_id_blob -o out.wvd
```

with the bytes taken straight from the repo. Then `pywidevine test out.wvd` —
`ACCESS_DENIED` means revoked, `INVALID_LICENSE_CHALLENGE` means malformed.
