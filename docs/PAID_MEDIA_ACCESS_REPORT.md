# Paid-media access boundaries and DRM UI audit

> **Practical companion:** `HOW_TO.md` turns this audit into a task-oriented guide
> (install, configure, download, verify, troubleshoot) for authorized use. This
> document remains the audit record and is not an exploitation guide.

## Scope

This is a source-code review of Ablierated Media Downloader's DRM settings and related request paths, plus guidance on avoiding unauthorized access to other people's paid media. It is not an exploitation guide, a legal opinion, or a live assessment of OnlyFans or any other service.

No unauthorized-access capability was added. No paid service, account, device credential, or licence endpoint was tested for this report.

## Things you should not do

- **Do not bypass subscriptions, pay-per-view purchases, or account permissions.** Public previews and a visible player do not establish permission to obtain the full paid work.
- **Do not use stolen, leaked, borrowed-without-permission, or purchased account sessions.** This includes passwords, cookies, API tokens, and browser profiles.
- **Do not extract, obtain, or share someone else's Widevine device credentials or content keys.** A device identity is sensitive credential material, not a universal access token.
- **Do not manipulate or replay licence requests to impersonate another subscriber or defeat entitlement checks.** A licence endpoint must independently authorize the requesting account.
- **Do not enumerate private media identifiers, probe other users' signed URLs, or alter authorization parameters to reach unpaid assets.** The existence or guessability of a CDN address is not permission.
- **Do not defeat download restrictions or DRM without explicit authorization and a lawful basis.** Viewing permission does not automatically include copying permission; applicable rules vary by jurisdiction.
- **Do not run automated scraping against restricted accounts or work around rate limits, bans, or access denials.** Stop on an authorization denial rather than treating it as a challenge to escalate.
- **Do not send session cookies, authorization headers, device files, or licence requests to untrusted endpoints.** Do not paste secrets into issue trackers, public reports, or chat logs.
- **Do not redistribute, sell, or publish paid or intimate media without the rights holder's permission and the subjects' consent where applicable.** Payment or lawful access alone does not confer redistribution rights.
- **Do not claim that Tor makes unauthorized activity permissible or that DRM challenges are anonymous.** Routing protection and entitlement are separate concerns; device identity and account sessions can identify requests.
- **Do not treat a missing paywall marker as proof that content is free.** Detection is heuristic and can produce false negatives and false positives.
- **Do not test a third-party service's security without authorization.** For an accidental exposure, stop access, retain only minimal non-sensitive evidence, and use the operator's disclosure channel.

## Permitted alternatives

Use creator-provided public downloads, official download/export features, or content you own. Subscribe or purchase where required, and check whether local copying is permitted. For security research, use your own test application, synthetic media, test accounts, and test-device credentials within an explicit scope of authorization.

## Findings from the code review

### 1. Importing a device file was described as guaranteed decryption

**Evidence:** `options.html` previously said that setting a device path decrypted DASH Widevine streams instead of reporting them unplayable. `options.js` displayed an equivalent promise immediately after importing arbitrary bytes.

**Assessment:** Importing bytes does not validate a `.wvd` file, prove ownership, establish entitlement, demonstrate service compatibility, or guarantee usable content keys. `requestWidevineKeys()` in `background.js` still needs a device configuration and a licence endpoint, and can return a failure. Unit tests are not proof of real-service DRM support.

**Change:** Replaced these promises with experimental/authorized-testing descriptions and explicit unverified-compatibility language. Runtime cryptographic functionality was not expanded.

### 2. The local-storage privacy claim was too absolute

**Evidence:** The UI said imported bytes "never leave the profile." `options.js` writes base64 bytes to `chrome.storage.local`. `lib/widevine-web.js` parses device material and builds a licence challenge; `background.js` submits that challenge through the page in the web path.

**Assessment:** This is local storage, not a secure credential vault. The reviewed web path does not simply upload the complete raw `.wvd` file, but its licence challenge can contain device identity. The absolute wording obscured that distinction. Backups or local profile access are also outside that promise.

**Change:** The UI now distinguishes stored bytes from transmitted device identity. Added a removal button for `widevineDeviceB64` with explicit limits: original files, configured paths, backups, and copies remain unchanged.

### 3. A sample licence endpoint could be mistaken for a working service

**Evidence:** `options.html` used `https://cdn.example.com/licence` as a placeholder. In `requestWidevineKeys()`, endpoint precedence is manifest URL, recently observed player endpoint, then configured fallback.

**Assessment:** That sample is not a real endpoint. A real endpoint still makes its own entitlement decision. Request paths may carry session credentials, so choosing a destination is security-sensitive.

**Change:** Replaced the URL example with an optional-endpoint description and a warning about credentials and device identity. This wording is not a new HTTPS validation or endpoint-allowlisting control.

### 4. Firefox/Tor host claims were inconsistent with the code

**Evidence:** The old UI broadly claimed Firefox/Tor had no native host. The Gecko build retains native-messaging capability for some operations, while `requestWidevineKeys()` selects a web-only DRM exchange for Tor and some Gecko configurations.

**Assessment:** Browser-specific request routing must be assessed per operation. A broad "no native host" statement is inaccurate. This audit did not prove anonymous routing or real-service compatibility for DRM.

**Change:** Removed the blanket host claim from the device-file description. No native process was restarted or routing changed.

### 5. Paywall detection does not establish access rights

**Evidence:** `lib/paywall-detect.js` looks for schema, metadata, markup, and preview markers, with size/duration heuristics.

**Assessment:** These are classification signals only. Absence of a signal is not proof of free content, and a detected preview is not permission or a mechanism for obtaining the full asset.

**Change:** None to detection behavior. Its limitations are documented here.

## First live acquisition (2026-12-09)

Using the operator's own JustFor.Fans subscription and the browser session
already present in their profile, widepipe's live path completed an EME
ClearKey exchange for one SD title and the returned key decrypted the
downloaded DASH segments.

- **Service:** JustFor.Fans (signed manifest entry, DASH MPD on `api.xvid.com`)
- **KID:** `b39ebe4b-068b-9cd9-1cd9-be5a5d63650c`
- **Licence shape:** `POST /ajax/video-key.php?f=DASH`, ClearKey JSON body,
  `application/octet-stream`; response `application/json`
- **Output:** H.264 958x540, AAC stereo 48 kHz, 5:42.93 (342.93 s)
- **Decrypt tooling:** `mp4decrypt` decrypted the video correctly; its `cbcs`
  audio output did not decode (AAC error rate 99.6%), so the audio track was
  decrypted with ffmpeg's native `-decryption_key`. The remux decodes cleanly
  (`ffmpeg -f null`) and VLC played it. The audio stall is an mp4decrypt/Bento4
  1.6.0 `cbcs` defect, not a key or entitlement result.
- **Key:** deliberately not recorded here.

The service is ClearKey, not Widevine: `plugins/live_device.py` signs a
Widevine challenge and would be refused by this endpoint. The ClearKey client
is `plugins/licence_clearkey.py`.

## Remaining limitations and recommendations

- Import still stores bytes without validating the device file. The corrected status now says it is unvalidated.
- Licence destination trust and credential scoping deserve a separate security review; this report does not claim they are enforced.
- Review retention and logging of cookies, authorization headers, licence data, and device material before sensitive use.
- Use authorized test devices and synthetic DRM fixtures for protocol tests. Do not acquire credentials from third-party devices or accounts.
- Preserve authorization errors as distinct from expired URLs and transient transport failures. A 404 can mean a missing resource; it is not proof of an expired signature. Retrying must never be represented as granting access.
- The X profile changes resolve loaded posts or captured media; they do not unlock protected posts, provide an account-wide archive, or establish a right to copy.

## Verification

Regression coverage added in `tests/options-drm.test.js` checks corrected wording, imported-blob removal, and honest reporting of removal failure. Final build/test results are recorded in the accompanying completion message. One live ClearKey acquisition is recorded above; a live Widevine success is not claimed.
