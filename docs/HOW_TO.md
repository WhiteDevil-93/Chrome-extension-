# HOW TO — Ablierated Media Downloader (authorized use)

A task-oriented guide derived from `PAID_MEDIA_ACCESS_REPORT.md`. That report is the
audit; this document is the operator's guide.

Every command below assumes the repository root:

```powershell
cd A:\ablierated-media-downloader
```

---

## 0. Start here: the authorization gate

Before any download, answer these. If any answer is **no**, stop — the downloader is
not the right instrument.

- [ ] Do I have a legitimate right to view this media (public, my own, licensed, or a subscription/purchase I made)?
- [ ] Does that right include making a local copy? Viewing permission does not automatically include copying permission.
- [ ] Am I using my own account session, not someone else's cookies, tokens, or browser profile?
- [ ] Is this a site I own or have explicit written authorization to test, if I am doing security testing?

A visible player, a public preview, a guessable CDN URL, or the absence of a paywall
marker answers **none** of these. `lib/paywall-detect.js` is a heuristic classifier,
not a permission check; it produces both false negatives and false positives.

---

## 1. Install and reload

### Chrome (unpacked)

1. Open `chrome://extensions`, enable **Developer mode**.
2. Run `node scripts/package.mjs --stage-only --allow-dirty`, then **Load unpacked** → select `A:\ablierated-media-downloader\dist\pack\extension`.
   The staged folder, not the repository root, is the load target. Chrome reserves top-level names starting with `_`. A root `__pycache__/` therefore blocks a root load with *"Cannot load extension with file or directory name __pycache__"*; root `conftest.py` deletes it at the start and end of every `pytest` run, so it only survives a killed run — delete the directory and Reload.
3. Confirm the id is `gofecpmebnbiioellhdpnfggeedmobgg` (derived from the manifest `key`). The hub pairs against exactly this id.
4. **After every build, click Reload.** Chrome caches the registered MV3 service-worker script while the manifest version stays the same, so an un-reloaded extension keeps running yesterday's code even though `background.js` changed on disk. This was verified live via CDP.
5. Chrome shows **"This extension is not listed in the Chrome Web Store and may have been added without your knowledge."** That is listing status, not an intrusion: nothing else added it, and the id in step 3 comes from the manifest `key`, so hub pairing survives relaunches. Dismiss it with **Allow extensions / Keep**. The dialog carries a countdown, and letting it expire disables the extension, which is what stalls the queue pump with items still counted as downloading. Never click **Remove** — `chrome.storage.local` survives, but the extension is gone and must be loaded again.

### Firefox / Tor build

```powershell
npm run build:firefox
```

This writes `dist/firefox/` and `dist/ablierated-media-downloader-tor.zip` and updates
`dist/BUILD_INFO.json`. No real Firefox/Tor instance has loaded this build in this
environment — install and test it yourself.

### Native host (needed for yt-dlp, remux, GIF conversion)

Enable the repository hooks and restore the protected-file ACLs once per clone:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-hooks.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1 -Verify
```

The final command must print `All eight files PASS verification.` The installed
`post-merge` hook repeats `-Verify` after merges. Re-run the applier after any
failed verification, and after a rebase or stash application that rewrote a
protected file.

Register the host:

```powershell
powershell -File scripts\register-native-host.ps1
powershell -File scripts\register-native-host-firefox.ps1   # separate registry location
```

The host writes only inside its configured roots. To grant another library root,
use the desktop tray's **Host grants…** action, or set
`ABLIERATED_HOST_EXTRA_ROOTS` at user level before the next host start. The blunt
`ABLIERATED_HOST_ALLOW_OUTSIDE=1` grant accepts any absolute path. Both grants are
operator environment settings, read once at host start and logged; restart the
browser/host after changing them.

Host Python is `C:/Python314/`. Dependencies: `requests`, `beautifulsoup4`, `pysocks`
(Tor SOCKS), `curl_cffi` (Chrome TLS impersonation), `Pillow` (GIF conversion),
plus `yt-dlp` and `ffmpeg` on PATH.

---

## 2. Build and verify

```powershell
npm run build
```

Chain: inline `lib/**` into `background.js` → regenerate `dist/firefox` + Tor zip →
lint → full Jest suite. Every suite must pass; the test count changes as coverage
grows. `npm test` includes `tests/build-consistency.test.js`.

Hub tests are separate:

```powershell
cd hub
C:/Python314/python.exe -m pytest tests/ -q
cd ..
```

`package.json`, `manifest.json`, `dist/firefox/manifest.json` and `dist/BUILD_INFO.json`
must all carry the same version — the build-consistency test fails otherwise. Bump all
three source versions together if you raise it.

Static security analysis is a separate gate: `pwsh -NoProfile -File scripts/static_audit.ps1`.
Its contract is **0 CLEAN**, **1 FINDINGS**, **2 INCONCLUSIVE**; rc0 is not used to
hide missing scanners or reported findings. See `docs/SECURITY-AUDIT.md` for direct
scanner paths, the current counts, and dependency triage.

---

## 3. Configure (Options page)

| Setting | Default | What it does |
|---|---|---|
| `useYtDlp` | `true` | Enables the native host / yt-dlp lane and automatic escalation. |
| `useHub` | `true` | Enables the local download hub. On by default: with no hub listening, items fall back to the browser engine one by one. |
| `hubUrl` | `http://127.0.0.1:18821` | Saved automatically when port discovery finds the hub elsewhere. |
| `ytDlpOutputDir` | Downloads folder | Where yt-dlp writes finished files. |
| `filenameTemplate` | `%(title)s [%(id)s].%(ext)s` | yt-dlp naming syntax (not the browser naming pattern). |
| `torSocks` | `socks5h://127.0.0.1:9150` | Tor SOCKS proxy; yt-dlp **refuses** the job if it is unreachable rather than leaking a direct request. |
| `widevineDevice*` | empty | Advanced DRM testing only — see §8. |

Leave the Widevine fields empty for ordinary downloads.

---

## 4. Download a single item or a page

1. Open the page containing the media in a tab and let it play or at least load.
2. Open the extension popup, choose your scope (`single`, `tab`, or `tabs`), and use the primary action.
3. Keep the tab open. The strongest acquisition lane fetches bytes **inside the owning tab** so it shares the player's cookies, Referer, and browser posture. Closing the tab removes that lane.

If the host is unavailable, the built-in engine still handles direct HTTP, HLS, DASH,
and segmented captures.

### What happens on a failure (the escalation ladder)

The failure path walks these in order; it does not give up on the first refusal:

1. Classify: `payload-not-media` (a 200 carrying HTML/JSON/an empty body), 401/403/404/410 (expired signature or entitlement refusal), 429 (rate limit — separate path).
2. Re-harvest a fresh URL from the owning tab's `performance` resource history.
3. SW-fetch HTML sweep → scraper → DOM-witness reload (`<video>`/`<img>` probe).
4. **Automatic yt-dlp escalation** on the *page* URL — once per page per session, so a later yt-dlp "Unsupported URL" cannot ping-pong back into the internal engine.
5. Only then mark the row failed, using the drop class as the reason.

A **404 is not proof of an expired signature**; it can be a genuinely missing resource.
A **429 is not an authorization denial**; it takes the rate-limit path.

---

## 5. Download all videos from an X / Twitter profile

`https://x.com/<user>` is a timeline URL with no yt-dlp extractor. The extension
resolves it to individual `/status/` posts first.

1. Open the profile's **Media tab** (`https://x.com/<user>/media`) and sign in.
2. Make sure videos actually play in that tab.
3. Run the yt-dlp action on the **profile URL**.

What it does:

- Scrolls the tab in viewport-sized steps, collecting video-post links as they render, waiting 900 ms per step, stopping after 4 consecutive empty viewports (end of timeline or a "Retry" wall). Caps: 150 viewports / 500 posts.
- Restores your original scroll position.
- Hands every collected `/status/` URL to yt-dlp as one batch (`yt-dlp (N videos)`).
- Falls back to captured `video.twimg.com` media if no post links were found.

**Limits, verified in unit tests but not against a live logged-in X session:**

- X virtualizes its timeline — only rendered posts exist in the DOM. Without the scroll, a static read sees one or two videos. The passive popup list still only shows loaded items; scrolling is the bulk action.
- Only the profile owner's own posts are collected. Retweets, quotes, ads, and recommendations link to other accounts and are excluded deliberately.
- This downloads **loaded posts**, not an account-wide archive. It does not unlock protected posts.
- `resolveXProfile()` requires a tab whose URL matches the requested username; it never harvests an unrelated X tab.

If you get one video, check that you used the **profile URL** with the Media tab open — not an individual post URL — and that videos are actually playing.

---

## 6. Start and verify the local hub

```powershell
cd hub
C:/Python314/python.exe -u -m hub --no-tray --port 18821
```

Note the working directory: `-m hub` must run from `hub/`, not the repo root.

### Verify with curl (token is in `hub/config.json`)

```powershell
$T = (Get-Content hub\config.json | ConvertFrom-Json).token
curl.exe -s -H "Authorization: Bearer $T" http://127.0.0.1:18821/health
# {"status":"ok","version":"0.1.0",...}
```

Expected: `200` with JSON. An unauthenticated request returns `403` by design.
The `deprecatedEventTokenUses` field counts successful legacy `/events?token=`
authentications; the preferred SSE lane uses short-lived `/events-ticket` tickets.

### How pairing works (verified live via CDP)

- A browser extension's cross-site **GET** sends **no `Origin` header**; a cross-site **POST** sends `Origin: chrome-extension://<id>`.
- Therefore the client pairs with **POST** to `/pair` (the front-runner guard requires an extension Origin there), and the token is the credential on `/health`, `/events`, and `/enqueue`. A present-but-foreign Origin is still rejected.
- `EventSource` cannot set headers, so the stream carries `?token=`.
- The client probes `18821` then `18789–18795`, rejects responders that answer `200 text/html`, and parks for 65 s on a `/pair` 429 instead of burning the 10/min pairing budget.
- A paired origin may re-pair **without** a nonce. The hub remembers every origin it has paired (`paired_origins`), so an extension that lost its storage — a new profile, a reinstall, a cleared store — heals itself on the next enqueue: it asks `/pair`, the hub answers with the token, and the queue moves to the hub. A nonce is only needed the first time an origin is seen; a 403 `bad-nonce` means exactly that.

### Port collision on this machine

`127.0.0.1:18789` is **wslrelay.exe**, not the hub — it answers `200 text/html` on `/events`
and `404` on `/enqueue`. If a stale `hubUrl` points there, clear it in
`chrome.storage.local` or let port discovery re-save `18821`.

---

## 7. Inspect a live run with Chrome DevTools MCP

Configured in `.pi/mcp.json` and `C:\Users\anon3\.pi\agent\mcp.json`:
`chrome-devtools-mcp@1.14.0`, pinned, `--categoryExtensions`,
`--experimentalIncludeAllPages`, and an unbranded Playwright Chromium
(`--executablePath`). Branded Chrome 158 silently ignores `--load-extension`.

The debug browser loads `dist/pack/extension`, never the repo root: the root
also holds `keys/` and the tool dumps, so Chrome refuses it (the reserved `nul`
name) or warns that the extension carries key material. `mcp-devtools-check.mjs`
runs `node scripts/package.mjs --stage-only` before every launch, so the folder
it loads is always the bundle the last build produced. For a manual **Load
unpacked** in your own profile, stage first and point the picker at the same
folder (the extension id is unchanged — it comes from `manifest.key`):

```powershell
node scripts/package.mjs --stage-only             # rewrite dist/pack/extension
# chrome://extensions -> Load unpacked -> dist/pack/extension
```

```powershell
pi mcp list                                      # expect: connected, 38 tools
node scripts/mcp-devtools-check.mjs              # pages + extension state + console
node scripts/mcp-devtools-check.mjs eval "Object.keys(self.__abl||{})"
node scripts/mcp-devtools-check.mjs open https://example.com
```

`self.__abl` exposes `hubSession`, `hubFailureSummary`, `hubConnectEvents`,
`hubEnqueue`, `resolveXProfile`, `startYtDlpDownload`, `escalateToYtDlp` and the
detection helpers for DevTools introspection.

**Two gotchas learned the hard way:**

- After a rebuild, delete `~\.cache\chrome-devtools-mcp` before a check — Chrome reuses the registered service-worker script at the same version.
- The first run on a fresh profile can time out; simply rerun.

End-to-end verification from the real service worker succeeded:
`hubSession` → `version 0.1.0`, `/events` → `200 text/event-stream`, `/enqueue` →
`200 {"status":"accepted"}`.

---

## 8. Do authorized DRM protocol testing (own fixtures only)

Only when you own the content and the test device, or have explicit written
authorization. Use synthetic media and test licences — never a third party's service
or device blob.

1. In Options, import a `.wvd` you are authorized to use (Firefox/Tor file picker), or set a path for the Chrome native-host lane.
2. Optionally set a trusted HTTPS licence endpoint. Precedence is: the stream manifest's own URL → a recently observed player endpoint (10 min) → your configured fallback.
3. Run against your own DASH/Widevine fixture.

On the Chrome native-host lane the exchange runs on the `widepipe` pipeline
(`python -m widepipe acquire` with the live device plugin): the manifest's
origin must be listed in `widepipe/targets.toml` under `[[dev]]` (the host sets
`WIDEPIPE_ALLOW_DEV_TARGETS=1`), and a redirect that leaves that allowlist
fails the run classified rather than quietly posting the device challenge
elsewhere. Loopback needs no entry — the fixture `[[dev]]` entry only waives
the credential requirement.

The plan the pipeline returns ends in `mp4decrypt` then `ffmpeg`; the host
rewrites both to the binaries it resolved (`ABLIERATED_MP4DECRYPT_PATH`, then
`tool-paths.txt`, then PATH). Bento4 is not shipped — install `mp4decrypt` or
the plan's command line is not runnable. The host also exposes a `decrypt`
action (`input`, `output`, `keys:[{kid,key}]`) so the step can be run without a
shell.

**What this does not do** (the UI now says so):

- Importing bytes does not validate the file, grant a subscription, establish entitlement, prove real-service compatibility, or guarantee usable keys. L3 only; L1 device blobs parse but produce keys no CDM will accept.
- `requestWidevineKeys()` can still return `{ keys: [], reason }`. Unit tests are not proof of live DRM support.
- Imported bytes live in `chrome.storage.local` (base64), **not a secure vault**. The licence challenge can carry device identity to the licence server. The server still decides entitlement.

**Remove imported bytes:** Options → **Remove imported device file**. This deletes only
`widevineDeviceB64` from extension storage; the original file, configured path,
backups, and copies remain. The status line says so explicitly.

---

## 9. Keep credentials out of logs and reports

- Never paste cookies, `Authorization` headers, tokens, `.wvd` bytes, licence responses, or full signed URLs into issues, chats, or public reports. Redact to host + status + drop class.
- `scripts/mcp-devtools-check.mjs` deliberately reports token *length*, not the value.
- Before sharing a console dump, review it for `hubToken`, `cookieHeader`, `authHeader`, and `?token=`.
- If you find an accidental exposure: stop accessing it, keep only minimal non-sensitive evidence, and use the operator's disclosure channel. Do not probe further.

---

## 10. Report a bug or a security issue

Include:

1. Extension version (`chrome.runtime.getManifest().version`, currently `2.5.5`) and browser/version.
2. The URL shape (host and path pattern), **not** the signed query string.
3. The terminal reason / drop class from the popup row.
4. The escalation steps attempted (page re-harvest, DOM witness, yt-dlp, hub).
5. HTTP statuses and content types, with secrets redacted.
6. Whether the tab was open and whether the media played.

For a suspected vulnerability, include your authorization scope and a minimal
reproduction against your own test fixture.

---

## 11. Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `EventSource ... MIME type text/html` / `Hub enqueue failed: 404` | Something other than the hub owns the port (here: wslrelay on 18789) | Verify `/health` returns JSON; clear stale `hubUrl`; let discovery re-save 18821. |
| `Hub event stream not opened` repeating | Pairing 429 or `bad-origin` swallowed by an old client | Reload extension; read the new cause-carrying warning; wait out the 65 s cooldown. |
| `Unsupported URL: https://x.com/<user>` | yt-dlp has no extractor for a profile | Use the extension's yt-dlp action on the profile URL with the Media tab open; it expands to `/status/` posts. |
| Only one video detected on X | Static DOM read against a virtualized feed | Use the profile action (it scrolls); passive popup list only shows loaded items. |
| `startDownload: HTTP error! status: 404` | Expired pre-sign, missing resource, or hub port collision | Check the ladder ran; 404 is now classified as blocked, not terminal. |
| `trun track id unknown, no tfhd was found` | Fragmented MP4 segment saved as `.ts`, no init segment | Expected: the file is kept and marked `unplayable` with a `remuxNote`. Only the manifest path gets init + segments. |
| Extension behaves like an older build | MV3 worker cached at the same version | Reload on `chrome://extensions`; delete the debug profile before an MCP check. |
| Tor yt-dlp job refused | SOCKS unreachable | Start Tor Browser (9150) or a daemon (9050); the host refuses rather than going direct. |
| Tests hang / `build freshness` fails | `dist/` not regenerated | `npm run build` (not just `npm run inline`). |

---

## 12. Boundaries (short form)

The full audit is `PAID_MEDIA_ACCESS_REPORT.md`. In one line: **use your own access, your own device credentials,
and your own content — and stop on an authorization denial instead of escalating it.**

The extension's "bypass" machinery is transport recovery (Referer/session reuse,
expired-signature refresh, page-context fetch, URL grammar probing, yt-dlp
escalation). None of it mints entitlement, and a device blob is not a subscription.

---

## Verification status of this guide

Grounded in: 32 Jest suites / 769 tests, 74 hub pytest tests, lint-clean build at
2.5.5, and live CDP checks against a running hub on 18821.

**Not verified here:** a live logged-in X profile harvest, a real Firefox/Tor install,
and any real-service DRM exchange. Those need your environment and authorization.
