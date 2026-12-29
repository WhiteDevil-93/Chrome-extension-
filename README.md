# Ablierated Media Downloader

A Chrome MV3 extension that sniffs and downloads web media through chunked, HLS, DASH and yt-dlp lanes — with side surfaces (context menus, panel, omnibox, shortcuts), an optional local native host, a token-gated coordination hub, and a widepipe acquisition path for authorized Widevine testing. See docs/integration.md for the surface and install runbooks.

**Build status (source inventory verified 2026-12-28):** version `2.5.11`; the current inventory is **103 Jest suites / 1,756 tests**; individual verification uses `npm run lint` (ESLint over the shipped sources, config in `.eslintrc.json`), `npm run check` (`inline` + `lint` + `test`; use the current gate output for suite/test counts and pass/fail), and `npm run build`, which inlines `cenc.js`, regenerates `dist/firefox/` plus the installable `.zip`, and then runs `check` against the artifact. `dist/BUILD_INFO.json` records a digest of every build input, and a test fails when the two disagree, so a stale `dist/` cannot be committed unnoticed. `.github/workflows/ci.yml` runs the same sequence, so this is now CI rather than a claim. Caveats: on this box `npm install fake-indexeddb` had to be run first, because that devDependency is declared in `package.json` but was missing from `node_modules`, and without it `tests/hash-index-idb.test.js` has no IndexedDB to load; `npm run watch` uses a polling runner (`scripts/watch-tests.mjs`) because OS-level file watchers — and therefore `jest --watch` — fail on SMB/UNC network mounts like the one this checkout sits on, so plain `jest --watch` is fine on a locally mounted clone. The Gecko/Tor manifest and package contents are verified by test, but no real Firefox/Tor instance has loaded this build in this environment, and note that the Chromium debug browser loads `dist/pack/extension` after staging, not the repository root.

## Features

### 📥 Advanced Download Capabilities
- **Chunked Downloads**: Breaks large files into manageable chunks for faster and more reliable downloads
- **Concurrent Downloads**: Support for multiple simultaneous downloads up to configurable limits
- **Automatic Resuming**: Continues downloads from where they left off after interruptions: queued and in-flight tasks are recovered from IndexedDB after a service-worker restart, and chunk fetching resumes from stored chunks
- **Queue Processing**: Downloads are pulled from a FIFO queue up to the concurrent-download limit; every task carries the same priority (nothing assigns a different one)
- **Download Progress**: Real-time progress tracking with detailed status updates

### 🔗 Link-Chasing Download Modes
- **Mode 1 — Single video**: the explicitly selected item at best available quality. No chase and no expansion.
- **Mode 2 — Tab + chase**: full harvest of the open tab, then one managed background hop per qualifying video-detail link. Direct items and chased full videos share the same queue, naming, session, retry and quality rules.
- **Mode 3 — All tabs + chase**: Mode 2 on every open HTTP(S) tab, including discarded tabs revived for harvest. Canonical detail URLs are deduped across tabs and every source tab stays on the ledger record.
- **Bounded lifecycle**: 50 chases per tab and 2 destination contexts by default, both configurable in Settings. Each managed context closes immediately after yield or drop; user tabs are never pooled. Budget, load and no-video drops are visible, and dead ends carry **Retry chase** and **Open link** actions.
- **Content purity and quality**: previews drop only against a full sibling with the same identity (`preview-superseded`), never because they are short. Ad networks, ad slots/creatives, storyboards and site chrome are excluded before size/kind rules. Dedupe compares quality: better renditions upgrade, and any later downgrade is ledgered with before/after markers. Remux/mux, container conversion and audio extraction are stream-copy only; an incompatible output keeps the original bytes with a ledger warning.
- **Starvation signature**: scanned/qualified high with `chasedYield` low means **classifier under-selecting** — investigate the classifier, not the download pipeline. Rising `preview-superseded`, `ad-network` and `site-chrome` counts are purity working, not starvation.
- **Shared challenge broker**: the normal request checks `cf-mitigated: challenge`, with HTML signatures only as fallback. Challenges are solved once per origin in a visible real tab, with no random reloads or UA/canvas/WebGL overrides; subsequent page/API/HLS requests reuse that session after payload validation. `cf_clearance` is only a hint, never proof. External handoff carries fresh cookies, the complete browser User-Agent and the identical proxy route; failed validation stays in the browser lane. Patchright persistent Chrome and Camoucat persistent context are the local fallback order, but neither package is installed on this host, so no additional solver service was added.

### 📺 Smart Media Detection
- **Multiple Stream Types**: Supports HLS (.m3u8), DASH (.mpd), and standard video/audio formats
- **Dynamic Detection**: Automatically detects and monitors media elements as they appear on the page
- **Watched Elements**: `<video>`, `<audio>`, and `<source>` tags, plus `data-hls-player` / `data-dash-player` attributes
- **Stream Analysis**: Identifies streaming protocols and format types
- **Passive Front Door**: While you browse, network-observed video manifests and direct media files land in the toolbar badge and the popup's “Videos on this page” list (`lib/stream-sentinel.js`) — one click queues them, DRM included

### 🛡️ Ad Blocking & Tracking
- **Fixed Rule Lists**: Two hardcoded domain categories — ads and tracking (`AdFilterEngine` in background.js) — there is no UI to define your own rules
- **Toggle-Based Control**: The two categories are enabled or disabled from the popup or options page
- **DeclarativeNetRequest**: Blocking runs through Chrome's DNR engine (dynamic rules on Chrome; two static rulesets on the Gecko build, which has no dynamic DNR API)
- **Settings Persistence**: Preferences are saved with `chrome.storage.local`

### ⚡ Performance Optimizations
- **Memory Sweep**: A `storageQuotaCheck` alarm every 5 minutes runs the storage-quota check and sweeps finished tasks out of the in-memory download map when `memoryOptimization` is enabled — there is no memory-percentage monitoring or garbage collection
- **Background Task Optimization**: Efficient workflow for long-running operations
- **Resource Allocation**: Downloads are limited by `concurrentDownloads`; media routes through chunked, HLS, DASH, or yt-dlp paths
- **Chromium First**: Written against the Chrome MV3 service-worker model; Edge behaves the same way. A separate Gecko build targets Firefox/Tor Browser (see below), but that runtime has never been exercised

### 🎨 User Interface
- **Modern Popup**: Clean, responsive interface for download management
- **Real-time Status Updates**: Live indicators for download progress and status
- **Quick Actions**: Pause, resume, cancel downloads with ease
- **Options Page**: Comprehensive settings for customization

## Installation

### The hub (an app, not a webpage)

The hub is a local FastAPI server with a web console, and it opens as a
**native desktop window** — QtWebEngine, no browser tab:

- **Desktop shortcut** — run `hub\create-shortcut.cmd` once; it puts an
  "Ablierated Hub" shortcut on the desktop (idempotent, refreshes on re-run).
- **Direct** — double-click `hub\open-hub.cmd`. It launches the native app
  (`pythonw -m hub.desktop_app`): the app attaches to a hub that is already
  listening, or starts one (same boot path as `python -m hub`), waits for it,
  and shows the console in a window with a system-tray icon. The window opens
  **already authenticated** — the app reads the hub token from the credential
  store and hands it to the console once; no pasting, no token bar in the app.
- **The token, and who it is for** — the hub is loopback-only, so the token is
  not defending the network (the loopback bind and the Host allowlist do that).
  It defends the surfaces a web page can reach: any site you visit can
  fetch/form-POST against `127.0.0.1` — CORS blocks reading the answer, not
  sending it — and other OS sessions have no keyring access. The app's window
  is the operator's own process on the operator's own machine, so it skips the
  gate; the **browser** console keeps it, and the tray's **Copy token** is
  where the browser surface gets it.
- **Tray** — the icon carries "Open console", "Show nonce" (the pairing
  nonce) and "Quit". Closing the window hides it; the tray keeps the app —
  and, when the app owns the server, the hub — alive. Quit stops both.
- **Fallback** — with no windowed python (or no Qt), the launcher opens the
  console in the browser instead and says so.

Manual equivalent: `cd hub && python -m hub.desktop_app` (windowed app) or
`python -m hub` (tray + server, headless with `--no-tray`).

### Asking a running hub from a shell

Every hub route except the shell itself is bearer-gated and the token lives in
the OS credential store, not `config.json`, so `curl /health` from a bare shell
answers `{"error":"unauthorized","code":"bad-token"}`. The `hub` command resolves
the token itself and answers in words:

```bash
cd hub
python -m hub status              # health + the table-wide shape, one screen
python -m hub lanes [host ...]    # which lanes this hub trusts, per host
python -m hub tail [N]            # newest N rows; the first column is the itemId
python -m hub attempts <itemId>   # every try that row had: lane, ms, reason
python -m hub next [browser] [N]  # dispense up to 8 stored URLs (marks them presented)
python -m hub replay <itemId>     # hop, page, request stamp, and the curl that repeats it
```

Exit codes are stable because a verb you cannot test from a script is a print
statement: `0` answered, `2` refused or no token to ask with, `4` nothing
listening, `6` the arguments were wrong. A hub older than the route prints
`restart it onto the current build` rather than pretending — the running hub
keeps serving while you read this.

### Native host confinement (and its two grants)

Apply and verify the protected-file ACLs after every clone:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1 -Verify
```

The repository's `post-merge` hook runs the verifier after merges. If it fails,
re-run the applier before launching the host.

The native host confines every filesystem entry point to `ABLIERATED_HOST_ROOTS`
(the platform path-list the launcher sets). Two operator-side grants widen it —
both are read once at host start and logged, and neither is a field the
extension's messages can set:

- `ABLIERATED_HOST_EXTRA_ROOTS` — additional roots (same delimiter), for a
  user-configured download directory that should live outside the default set.
- `ABLIERATED_HOST_ALLOW_OUTSIDE=1` — the blunt instrument: any absolute path is
  accepted. For operators who need write-anywhere without enumerating roots.

The sender-side `allowOutside` flag is inert: `confinePath` ignores it, so a
compromised client cannot widen the boundary by setting a field (RT-001
residual closure; the refusal message names the remedy).

Setting a grant: the desktop app's tray has a **Host grants…** action that
edits both at user level, or set them by hand before the host starts —
`dist\register-host.cmd` and the host launcher note the variables. A grant
takes effect on the next host start, not mid-session.

### From Source

1. Clone this repository or download the extension files
2. Navigate to the extension directory:
   ```
   A:\ablierated-media-downloader
   ```

**Host Python (native messaging: yt-dlp + `bypass.py` + GIF conversion):** `C:/Python314/` — the bypass imports `bs4`, so it needs `requests` + `beautifulsoup4` installed; `pysocks` additionally lets the Tor SOCKS proxy the host injects take effect for Python fetches, and `curl_cffi` enables Chrome TLS impersonation (without it Cloudflare-watched fetches fall back to plain requests, 403'd). GIF conversion uses `Pillow` (`PIL`). On this machine all five are installed; `C:/Users/USERPC/miniconda3/` has requests but no bs4.

3. Load the extension into your browser:

   **Chrome/Edge:**
   - Run `node scripts/package.mjs --stage-only --allow-dirty` to refresh the runtime folder.
   - Open chrome://extensions/
   - Enable "Developer mode"
   - Click "Load unpacked"
   - Select `dist/pack/extension`, **not the repository root** — the root carries
     `keys/*.wvd`, `tools/wvdump/out/*/private_key.pem` and scratch PEMs, and
     Chrome warns about each one. The staged folder is built from the runtime
     list only and ships no keys.
   - The id source is `manifest.json`'s `key`, nothing else. §9 gate 1 retired
     `keys/extension-key.pem`: no private half of `manifest.key` exists on disk,
     so no CRX can be signed consistently with the id the registrar writes.
     `node scripts/package.mjs` therefore stages and zips for Load-unpacked;
     supply the private half beside it and the CRX path revives on the next
     pack, with the mismatch assertion guarding the fork.

   **Firefox:**
   - The Chrome-format manifest in the repository root will not load in Gecko
   - Build the Gecko target first (`npm run build:firefox`, described below), then install the produced directory or `.zip` — see "Tor Browser / Firefox (Gecko build)"

### Tor Browser / Firefox (Gecko build)

The root directory is a Chrome-format manifest and will not load in Gecko. Build the
Gecko target first:

```
npm run build:firefox      # writes dist/firefox/
```

This produces two equivalent installable archives, plus the unpacked directory:

```
dist/firefox/                            unpacked (for developers)
dist/ablierated-media-downloader-tor.zip installable (the only package)
```

Install in Tor Browser via `about:addons` -> gear menu -> **Install Add-on From File**,
and pick the `.zip`. The archive has `manifest.json` at its root with no wrapping folder,
which is what that installer expects.

The build applies these deltas, so the two targets cannot drift apart:

- `background.service_worker` becomes `background.scripts` (Gecko uses an event page)
- drops `identity`, `declarativeNetRequestWithHostAccess` and the `key` field
- keeps `nativeMessaging`, which the yt-dlp host needs
- adds `browser_specific_settings.gecko` (id and `strict_min_version: 140.0`)
- adds two static `declarative_net_request` rulesets, because Gecko has no dynamic DNR rules

**Status: the Gecko build output exists and the build script runs, but this add-on has never been exercised in a real Firefox or Tor Browser runtime** — treat the Firefox/Tor columns below as design intent, not tested behaviour.

#### yt-dlp runs through Tor

The native host spawns `yt-dlp` as an ordinary OS process, which does not inherit the
browser's proxy — left alone it would fetch media from your real IP while the browser sits
on Tor. So the extension passes its Tor SOCKS address to the host on every request
(`torSocks`, default `socks5h://127.0.0.1:9050`; 9150 remains the fallback), and the host:

1. checks the SOCKS endpoint answers before starting anything, and
2. runs `yt-dlp --proxy <that address>` for both probe and download,
3. **refuses the job** if SOCKS does not answer, rather than falling back to a direct
   connection.

`socks5h://` is deliberate: DNS is resolved at the exit node, so lookups do not leak.
`ffmpeg` remuxing stays enabled — it only touches local files.

The host must be registered for Firefox, which is a separate registry location from Chrome:

```
powershell -File scripts\register-native-host-firefox.ps1
```

Tor must be running and its SOCKS port reachable when you use any yt-dlp feature. With Tor
Browser open, that port is already listening.

#### What the Tor build still refuses

Cloud uploads to Google Drive. Sending a Drive token through Tor is a bad idea
regardless of whether the request would succeed, so the `identity` permission
is dropped and `initiateGoogleAuth` returns "Cloud uploads are disabled in the Tor
build" (a Tor install can therefore never hold a token to upload with).

#### Caveats

- **Unsigned add-on, and that is fine here.** This is not signed by Mozilla. Tor Browser
  ships with `xpinstall.signatures.required` already set to `false` in its bundled
  `greprefs.js` (unlocked), so unsigned add-ons install with no `about:config` change. On
  stock Firefox Release/Beta the same build would be refused; `about:addons` -> Install
  Add-on From File is the route in both cases.
- **The proxy guarantee is unverified.** The extension's own network calls use
  browser-context `fetch()`, which should follow the browser proxy, but this could not be
  confirmed end-to-end: extension background code does not appear to execute when the
  browser is launched with a custom profile, which is the only way this was tested
  automatically. Verify manually before trusting it for anything sensitive.
- Tor Browser has no Widevine DRM, so DRM-protected streams will not play there.

## Usage

### Basic Usage

1. **Click the extension icon** in your browser toolbar
2. **Manage downloads** from the popup interface
3. **Enable/disable features** using the quick toggle buttons
4. **Browse download history** and manage completed downloads

### Browse and queue — videos find you

Browse any page — detected videos appear in the toolbar. Click to queue. DRM
videos are decrypted automatically.

The extension watches what the page loads while you just browse (video
manifests and direct media files, nothing else) and lists them under “Videos
on this page” in the popup, each with a single **Queue** button. DRM-shaped
streams are marked and routed to the widepipe lane, where they are decrypted
on the way to disk; everything else takes the regular lane. The toolbar badge
is the status light: tabs with detected videos, then active hub jobs, then a
brief green flash when a download completes.

All detection is local; nothing phones home.

### Download Media

1. Navigate to a website with media content
2. The extension detects available media: the content script scans the DOM and the background sniffs network responses
3. Choose what to save from the popup (media on the page is not downloaded by clicking it; whether detections auto-download is decided by the `autoDownloadEnabled` setting)
4. Monitor progress in the extension popup

### Advanced Features

#### Ad Blocking

1. Open the options page
2. Toggle "Enable Ad Blocking" or "Block Trackers"
3. The domain lists are fixed in `AdFilterEngine.categoryRules` (background.js); there is no user-defined rule set

#### Download Settings

- **Maximum Concurrent Downloads**: Set the number of simultaneous downloads
- **Chunk Size**: Adjust the size of download chunks (1-5 MB)
- **Retry Attempts**: Configure automatic retry attempts for failed downloads

#### Storage Settings

- **Storage Location**: Choose browser default or custom location
- **Max Storage Quota**: Set limits for temporary storage usage (options slider 1024-10240 MB)

#### Paced take queue (design — not yet built)

Bulk-acquisition lane under design: hub-paced jobs (150–240 s jitter), real-tab
playback as telemetry cover, issued-URL grab with sha verification, metadata
ledger, hub-side pause and stop conditions. Rationale, measured constraints and
the full state machine: [docs/PACED-TAKE-QUEUE.md](docs/PACED-TAKE-QUEUE.md).

## Pre-push sanitisation

The origin is public, so the repo ships a pre-push gate that refuses any push
whose outgoing commits contain private paths or session material. Enable it once
per clone:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-hooks.ps1
```

The policy — private globs, public binary allowlist, secret patterns, and the
explicit public/private decisions for the barrier docs and device blobs — lives
in `scripts/prepush_policy.toml`. Audit the decisions at any time:

```powershell
C:/Python314/python.exe scripts/prepush_sanitize.py --audit
```

A violation exits non-zero with the path and line, and git refuses the push.
`git config core.hooksPath` is local configuration, so re-run the installer
after a fresh clone.

## Architecture

### Core Components

#### Service Worker (`background.js`)
- Manages download queue and coordination
- Handles ad filtering rules
- Manages storage operations
- Processes background tasks

#### Content Script (`content.js`)
- Detects media elements on web pages
- Monitors DOM changes for new media
- Facilitates media download requests
- Communicates with background script

#### Popup Interface (`popup.html`/`popup.js`/`popup.css`)
- One primary Download button; the engine picks the method (chunked fetch,
  manifest, native yt-dlp) from the URL
- Scope switch (Item / This page / All pages) and type chips narrow the pick
- Detection line shows what was found before you click; an optional linked-page
  crawl widens a bulk pass
- Download management with live progress, Open / Delete, and Retry on failures
- Clear finished sits beside the rows it clears
- Settings and local-tool checks fold away under Settings &amp; tools

#### Options Page (`options.html`/`options.js`/`options.css`)
- Comprehensive configuration
- Statistics and monitoring
- Advanced settings
- Reset functionality

### Database Structure (IndexedDB)

#### Object Stores
- `downloads`: Download metadata and progress (keyPath `id`)
- `chunks`: Chunked download data storage (keyPath `[downloadId, chunkIndex]`)

#### Key Paths
- `downloads.id`: UUID (crypto.randomUUID)
- `chunks`: indexed by `byDownloadId` on the `downloadId` field

## JavaScript Architecture

### Source layout

```
background.js        service worker; orchestration only (scheduler, dispatch, message
                     routing, glue); inlined modules sit in sentinel blocks
cenc.js              CENC/CTR decryption, inlined at build time
lib/media-naming.js  what a URL, filename and container are; inlined at build time
lib/adaptive-throttle.js  per-host token bucket + jittered retry backoff; inlined
lib/drop-classes.js  frozen drop-class vocabulary; inlined (and loaded by popup.html)
lib/funnel-classes.js  funnel stage classes: terminal / render / in-flight; inlined
lib/failure-memory.js  403/410/429 ledger + per-page re-scrape cap; inlined
lib/header-engine.js   per-host Referer DNR rules + download header pairs; inlined
lib/page-acquisition.js  page-context fetch lane + escalation ladder; inlined
lib/session-capture.js   partition-aware cookie capture + gated-host probe; inlined
content.js           in-page detection
popup/options        UI
native-host/         yt-dlp, ffmpeg, Python helpers (Node, runs outside the browser)
```

`background.js` is the only file either browser loads as the worker, so shared
code is inlined into it rather than imported: Chrome treats it as a module and
Gecko as a classic script. Modules are edited in place and compiled in by
`npm run inline-cenc`; `background.js` outside the sentinels is hand-written.

**Division of labour (structural rule, replaces the old 7500-line ceiling):**
`background.js` is the orchestration layer — scheduler, dispatch, message routing,
glue. It may not gain new subsystems. New lanes, engines, parsers and protocols
go in a dedicated `lib/` module with its own test file; funnels and telemetry are
glue and stay where the glue lives. `max-lines` in `.eslintrc.json` is a backstop
(6000 counted lines for `lib/`, 11000 for this file), not the contract — and it counts the inlined copies, so a
file that shrinks hand-written code can still grow on disk. The number that says
anything about orchestration debt is the hand-written region, not the total.

### Classes

#### AdFilterEngine
Fixed ad/tracker domain lists applied as declarativeNetRequest rules

#### DownloadStorage
IndexedDB wrapper for chunk and metadata storage

#### PriorityQueue
FIFO download queue (all tasks carry priority 0 today, so ordering is plain FIFO)

#### DownloadEngine
Core download orchestration with chunked downloads

#### MediaDetector (content.js)
Media stream detection and monitoring

#### MemoryManager
Sweeps finished tasks out of the active download map when `memoryOptimization` is on

#### VideoScraper
Fetches a video page and scrapes video-page links

### API Layer

#### Chrome/Firefox Namespace Handling

```javascript
function geckoEngine() {
  return typeof browser !== 'undefined';
}
```

background.js treats the presence of the `browser` namespace as the Gecko engine signal; the Gecko build additionally ships a `tor-build.json` marker that forces the same behaviour.

### Message Handling

#### Messages from Popup
- `download`: Request new download
- `toggleAdBlocking`: Enable/disable ad blocking
- `toggleTrackers`: Enable/disable tracker blocking
- `pauseDownload`: Pause specific download
- `resumeDownload`: Resume paused download
- `cancelDownload`: Cancel specific download
- `getActiveDownloads`: Get current download status
- `getLibraryDownloads`: Get the finished-download library
- `getDetectedMedia`: Get media detected for the current tabs
- `getSentinelStreams`: Get the passively detected streams for the current tab

#### Between Background and Content Scripts
- `mediaDetected` (content → background): Notification of detected media
- `collectImages` (background → content): DOM image collection for the popup grid
- `startDetection` / `stopDetection` (background → content): Resume or suspend detection
- `downloadMedia`: handled inside content.js; nothing currently sends it

#### Messages to Components
- `downloadProgress`: Progress updates
- `downloadComplete`: Download completion notification
- `downloadFailed`: Download failure notification
- `sentinelUpdated`: The sentinel saw (or wiped) a stream; the popup repaints its stream list

## Configuration

### Default Settings

```javascript
{
  "autoDownloadEnabled": true,
  "autoMergeChunks": true,
  "sendReferer": true,
  "adBlockingEnabled": false,
  "trackersEnabled": false,
  "memoryOptimization": true,
  "saveToGoogleDrive": false,
  "remuxToMp4": true,
  "concurrentDownloads": 3,
  "chunkSize": 1,
  "retryAttempts": 3,
  "maxStorageQuota": 5120,
  "maxRelatedPages": 10,
  "storageLocation": "browser",
  "customLocationPath": "",
  "namingTemplate": "",
  "useYtDlp": true,
  "ytDlpOutputDir": "",
  "filenameTemplate": "%(title)s.%(ext)s",
  "torSocks": "socks5h://127.0.0.1:9150"
}
```

### Permissions

- `downloads`: Saves files via chrome.downloads
- `downloads.ui`: Fills in `DownloadItem.absolutePath`; the native host needs the absolute path for remux, mux and GIF conversion, and without it the extension hands ffmpeg a name relative to the Downloads folder
- `storage`: Local storage for settings (chrome.storage.local)
- `unlimitedStorage`: The download database and the content-hash index are not bounded by the 10 MB `storage.local` quota, which the index previously outgrew
- `cookies`: Reads page cookies to build auth headers for media fetches
- `alarms`: Schedules the periodic storage/quota check
- `webRequest`: Sniffs media responses for the detection pipeline
- `scripting`: Re-injects `content.js` into a tab that was open before the extension reloaded
- `nativeMessaging`: Talks to the local yt-dlp/ffmpeg host
- `declarativeNetRequest`: Ad/tracker blocking rules
- `identity`: Google Drive cloud saves (dropped in the Gecko build)
- `<all_urls>`: Cross-site media detection

`downloads.ui` is Chrome-only and is dropped from the Gecko manifest; Firefox
answers `absolutePath` on the strength of `downloads` alone.

## Performance Considerations

### Download Performance
- Default chunk size is 1 MB (`DEFAULT_SETTINGS.chunkSize` in background.js); the options slider allows 1-5 MB
- 3 concurrent downloads for typical internet connections
- Failed chunk fetches retry up to `retryAttempts` times with a 1s, 2s, 3s... delay between attempts

### Memory Management
- Every 5 minutes the `storageQuotaCheck` alarm runs `DownloadStorage.checkStorageQuota()` and, when `memoryOptimization` is on, sweeps completed/failed/cancelled tasks out of the in-memory download map
- There is no memory-percentage threshold and no garbage collection

### Storage Performance
- IndexedDB for efficient chunk storage
- Chunk index for fast retrieval
- Automatic merging of completed chunks

## Browser Compatibility

| Feature | Chrome | Edge | Firefox / Tor (Gecko build) |
|---------|--------|------|------------------------------|
| Manifest V3 service worker | ✅ | ✅ | Event page (`background.scripts`) |
| IndexedDB | ✅ | ✅ | ✅ (designed; untested) |
| declarativeNetRequest | Dynamic rules | Dynamic rules | Static rulesets only |
| Service Workers | ✅ | ✅ | Event page, not a service worker |
| Native messaging (yt-dlp host) | ✅ | ✅ | ✅ separate registration script |

The Chrome-format target is the exercised one: the automated harness runs on Edge. The Gecko build output is produced by `npm run build:firefox` but has never been loaded in a Firefox or Tor Browser runtime.

## Troubleshooting

### Downloads Not Starting

1. **Check permissions**: Ensure all required permissions are granted
2. **Verify internet connection**: Check your network status
3. **Review console logs**: Open browser DevTools for error messages

### Ad Blocking Not Working

1. **Check rule status**: Verify the ad/tracker toggles are enabled
2. **New requests only**: DNR rules act on requests made after they apply; reload the page to re-fetch
3. **Check network tab**: Confirm the blocked domains stopped loading

### Media Not Detected

1. **Enable auto-download**: The `autoDownloadEnabled` setting controls whether detections queue themselves
2. **Check page structure**: Ensure media elements are properly structured
3. **Refresh page**: Restart content script detection

### Duplicate Files (`Title (1).mp4` … `Title (100).mp4`)

The browser appends `(n)` when two saved files share a name. That is a naming
collision, not a download bug: before 2.1.21 every asset in a gallery got the
page's one title as its filename. Loading the unpacked extension does not fix
files already on disk, so run the cleanup tool:

```
python scripts/dedupe_media.py "D:/DWhelper"              # dry run, prints the plan
python scripts/dedupe_media.py "D:/DWhelper" --apply \
    --trash "D:/DWhelper_trash"                            # reversible
```

It decides duplicates by SHA-256 of the bytes (never by name), keeps the copy
whose name has no `(n)` suffix, and can re-label files whose extension
contradicts their container. Empty or unreadable files are left alone. Pass
`--json plan.json` to review the full plan before applying it.

### "Server sent a non-media body for a video URL"

The server answered with something that is not media — usually JSON, HTML or a
login page — so nothing was saved. On RedGifs this was systematic (the player's
JSON endpoint was queued as the clip) and is fixed in 2.1.21. Elsewhere it
usually means the request was blocked or the link expired. `Referer`/`Origin`
are now sent automatically from 2.2.0, which clears the hotlink-protection case.
Use **Download with yt-dlp** for anything left.

### DRM-protected streams (Widevine)

If a DASH manifest declares Widevine, the download fails with an explicit
message rather than saving ciphertext. To decrypt instead of reporting:

1. Put an L3 **device blob** (`.wvd`) on disk and set its path in Options →
   *Widevine Device Blob*.
2. Set the site's **licence server URL** in Options → *Widevine Licence URL*.
   Copy it from the player's licence request in DevTools → Network.

The extension then POSTs a challenge from the device blob, verifies the signed
licence, unwraps the content keys and AES-CTR-decrypts each segment.

Verified in this build:

- Challenge construction, context derivation and licence parsing match
  pywidevine field for field. The challenge is **RSA-PSS/SHA-1 signed** with the
  device key and carries `request_time`, a random `key_control_nonce` and a
  `request_id` (32-char OEMCrypto counter hex for Android devices, 16 raw bytes
  for Chrome). An unsigned challenge is rejected with
  `INVALID_LICENSE_CHALLENGE`, which is indistinguishable from a bad device.
- A full challenge -> POST -> signed-licence -> key cycle runs over HTTP against
  a server implementing the protocol.
- CENC decryption round-trips **real container geometry**: a 490 KB segment taken
  from the live Bitmovin stream (100 samples, moof 4705 bytes, data at 4713,
  subsamples 18/736 then 6/1136) was re-encrypted with a known key and restored
  **exactly**, all 485,207 bytes.
- `Referer` was confirmed necessary in the field: the Bitmovin MPD returns 403
  without one and 200 with one.

**Live key fetch status (2026-12-02).** cwip 500-cells remain the open
question; the local loopback fixture is green today and is the operative
acceptance target.
The cwip shaka proxy refuses all cells identically — community and sony
blobs, pywidevine and the extension's JS builder, raw and base64-wrapped,
with and without privacy wrapping — and the 500-body is **15 plain ASCII
`INVALID_REQUEST` bytes**, a plain-text refusal not a signed Widevine error.
So cwip is not usable for a key-material verdict, and the refusal is
unattributable to key material as-is. The fixture is exercised instead:
both blobs build a challenge and parse_license() accepts the 391-byte
synthetic licence, and the CLI `getkeys` path passes for both — a pipeline
proof, not key material.
The docker-compose fixture (`fixtures/docker-compose.yml`) is a spec that CI
brings up and probes — the Fixture smoke test in `ci.yml` builds it — but the
full local stack behind it has not been run end to end. The fixture README
carries the two-part verdict: local fixture green, cwip 50-50 refusal
unresolved, keydump parked until c-minus is actually decided by a fresh .wvd.

Device blobs are inert: a PEM key and a protobuf `ClientIdentification`, no
executable content. The certificates in both tested blobs have public keys that
match the private key shipped beside them, which is a cheap way to spot a
fabricated or spliced blob.

A `.wvd` is **not** protobuf: it is `WVD` + version + type + level + flags, then
Int16 length-prefixed RSA key and client_id. Reading it as protobuf fails with
"unsupported wire type 7".

Notes and limits:
- This is L3 (software) only. An L1/HW stream served with a robustness demand
  the blob cannot satisfy will be rejected by the licence server; that rejection
  surfaces as the message above with the server's code.
- The blob is a credential. Anyone with it can request keys as that device, and
  shipping one is legally greyer than the rest of this extension. Keep it local.
- Multi-KID streams (per-sample `lmsg` key rotation) are not handled: one active
  KID per track is assumed.
- `native-host/widevine.py` needs the `cryptography` package
  (`pip install cryptography`).

## Black Hat Space companion lane

The default library is `A:\Users\anon3\Videos`; Black Hat Space is an
additional destination, not a silent move of the existing library.

```bat
npm run black-hat-space -- status
npm run black-hat-space -- webmap "https://example.test/page"
npm run black-hat-space -- download "https://example.test/video.mp4" "My clip"
npm run black-hat-space -- ai "Assess this downloader lane"
npm run black-hat-space -- ai-download "https://example.test/video.mp4" "My clip"
```

`status` checks Black Arsenal at `http://127.0.0.1:8377` and the UNC folder
`\\10.254.46.2\D\Blackhate space`. `webmap` submits an authorized Black Arsenal
`webmap` job. `download` writes to `Blackhate space\downloads` with yt-dlp's
`bestvideo+bestaudio/best` format and the configured Tor proxy. Override the
endpoints with `BLACK_ARSENAL_URL`, `BLACK_HAT_SPACE_ROOT`,
`DOWNLOADER_TOR_PROXY`, and `ABLIERATED_YTDLP_PATH` as needed. `ai` uses the
local `heretic-assessment` endpoint at `http://127.0.0.1:18532/v1`; override it
with `BLACK_HAT_AI_URL`, `BLACK_HAT_AI_MODEL`, `BLACK_HAT_AI_API_KEY`, or
`BLACK_HAT_AI_MAX_TOKENS`. `ai-download` tries the ordinary yt-dlp path first.
AI is consulted only if that path fails; its filename suggestion is a fallback,
never an override of an explicit title or media/quality selection. The native-host
launcher also grants that UNC folder as an additional confinement root.

## Contributing

Extensions can be contributed to and modified. The modular architecture allows for easy addition of:

- New download protocols (HLS, DASH, etc.)
- Custom ad filtering rules
- Additional UI components
- Performance optimizations

## License

This extension is provided as-is for use in web browsers.

## Support

For issues, questions, or feature requests:
- Check the Troubleshooting section
- Review the browser console for error messages
- Consult the API documentation in the source code

## Changelog

### 2026-12-09 — the merge lane that was never a Firefox problem: the service worker has no object URLs

The field log (Dec 4–8, `native-host/host-stderr.log`) carried twenty-odd
`mergeChunks` failures — every pmvhaven HLS manifest, plus direct mp4s from
ahcdn/getrunpod/gayporno — all wearing the same message: *"File is too large
for data-URL download and object URLs are unavailable … Firefox event page
configuration."* The attribution was wrong, and the logs prove it: the stacks
read `chrome-extension://gofecpmebnbiioellhdpnfggeedmobgg`, the id derived from
`manifest.json`'s `key` — the live **Chrome** build, not the Gecko one — and
the native host was answering its `logEvent` calls the whole time (only
non-Gecko builds do that; `isTorBuild()` classifies every Gecko manifest out).

The real cause is a platform fact the merge lane had mis-filed:
`URL.createObjectURL` **does not exist in a service worker at all** ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/URL/createObjectURL_static):
"not available in Service Workers"), while a Gecko event page has it and never
hit this branch. So in the Chrome build every merged blob took the fallback
chain: under 128 MB a data URL (which is also why the Dec 8 gayporno.fm row
ended *"the download did not land in the browser folder"* — a ~100 MB `data:`
URL handed to `downloads.download`), over the gate a hard throw, and manifests
always threw.

- **The offscreen-document lane** (`offscreen-merge.html` /
  `offscreen-merge.js`): when the background context has no object URLs and
  `chrome.offscreen` exists, `mergeChunks` streams the staged chunks over a
  runtime port (structured clones, no base64) to an offscreen document, which
  assembles the blob, mints the URL, **runs the download itself** and revokes
  the URL when that download reaches a terminal state — URL, download and
  revocation stay in one context, the documented offscreen pattern. The
  worker resolves the path through its ordinary `resolveSavedPath` flow, so
  remux/mux/relocate and cancel all keep working. Folder choice rides the
  lane too (the document needs the final filename), including the
  subdirectory→root retry ladder. The manifest already carried the `offscreen`
  permission; nothing new is granted. The document closes itself once no port
  and no download of its own is left; a failed lane falls through to the
  data-URL / source-URL chain and logs `offscreen-merge-failed`, so the next
  field log names the dead step instead of guessing at Firefox.
- **The loud failure now tells the truth**: past the data-URL gate with no
  object-URL channel, the error names whether the offscreen lane ran and died
  (with its message) or was absent.
- Pinned by six tests: the worker side (lane saves a 128 MB+ merge past the
  data-URL gate from a manifest source; lane failure falls back to data URLs;
  manifest failure names the dead lane) in `tests/background-functions.test.js`,
  and the document side (assemble → download → terminal-state revocation →
  close; stays open while its download runs; refused download answers with an
  error) in the new `tests/offscreen-merge.test.js`. Suite: 35 / 841 green.

Still open, unchanged: the transient `fetchWithTimeout` "Failed to fetch" on a
chunked body (Dec 4) is the retry path working as designed, and the hub lane —
which would have routed most of these URLs to yt-dlp server-side — was simply
not running on Dec 8 (no hub events in the host log; it is up on 18790 again).

### 2026-12-08 — the download path: a cut body survives, the move lands, the hub is up

Three separate breaks sat between a queued download and a file in the library.
Each is fixed and each is pinned:

- **A mid-stream cut was the item's death** (the stall). The Dec 6 hub log
  carries the evidence: a 305 MB ahcdn body died at 48 MB with `IncompleteRead`,
  the exception escaped `fetch_item`, the worker failed the item, and
  `fail_item` deleted the `.part` — so nothing could resume and a manual retry
  restarted the whole file, whose token URL had usually expired by then. Lane 2
  now owns the mid-stream retry (`LANE2_STREAM_ATTEMPTS = 3`): record what
  landed, re-GET with `Range` from that offset, and fail by name
  (`stream-broken:<Exc>`) only when the attempts run out or a retry gains no
  bytes. A dead SOCKS exit also falls through to the direct hop instead of
  killing the item at the connect gate. Three tests pin it: cut-at-half
  completes via Range resume, a refused proxy lands the file with
  `proxyBypassed=1`, and an origin that ignores Range and cuts every response
  exhausts the attempts and names the failure. Hub suite: 103.
- **The library move was denied by the host's own confinement** (the
  "downloaded but nowhere" failure). `moveFile` confines both ends, and the
  launcher's root list carried the library in both spellings but not the
  browsers' download folders — so every finished download's move out of
  `A:\Users\anon3\Downloads` came back `path outside configured roots` (the
  Dec 7 `move-failed` lines). The launcher defaults now include both download
  folders that exist on this box. Probed through the real host over the
  length-prefixed protocol: a synthetic download-folder→library move succeeds,
  `C:\Windows\win.ini` is still denied, and the Dec 7 straggler
  (`A Trusted Crypto & Tokenized US Stocks Trading Platform.mp4`, 1,959,112
  bytes) was moved to the library through the same path.
- **The hub itself had been down since Dec 6 18:34** — no listener, a stale
  lock whose PID was dead — so every hub-routed item died `hub-offline`.
  Restarted headless on the config port (18790, inside the extension's probe
  list) and proven live: a 3 MiB loopback mp4 enqueued → lane 2 → `complete`
  in ~2 s, file landed at `A:\Downloads\Ablierated\Downloads\`.

Reported, not changed: Chrome's download directory points at `D:\DWhelper` and
another profile at `D:\Downloads`, and **D: does not exist on this machine** —
those two profiles' saves go wherever Chrome falls back, and neither folder is
a confinement root. `ABLIERATED_FFMPEG_PATH` in HKCU Environment overrides
`tool-paths.txt` with the older `DownloadHelper CoApp` ffmpeg (functional, but
it shadows the documented precedence). The Dec 6 hub ran on port 18830, which
the extension's candidate list `[18821, 18789–18795]` never probes — start the
hub with its config port or `settings.hubUrl` must name it. Tor (9050/9150) is
not running: onion items fail by name until it is, clearnet items are
unaffected because the socks fallback applies to `.onion` only.

### 2026-12-08 — CI covers widepipe, and the build-status counts are re-measured

The widepipe suite was the last Python package whose tests nothing in CI ran:
the scraper and hub steps had landed, widepipe's had not. `ci.yml` now carries
a Widepipe suite step — and wiring it exposed why "the suite passes" had only
ever been read off one interpreter: two modules skip at import when their
dependencies are absent, silently. `test_hub_app_auth` drives a real uvicorn
instance of the sibling hub package, so the step installs `../hub[test]`
alongside widepipe's own extra (depending on step order would have made those
tests pass-or-skip by accident); `test_socks_tls` generates its TLS fixture
with `cryptography`, now declared in widepipe's `test` extra instead of
arriving free from whatever else a dev interpreter happens to carry. Measured
in a venv simulating the runner: 150 passed, 12 skipped of 162 collected —
the skips are the by-design opt-ins (7 conformance-plugin, 5 live-CDM behind
`WIDEPIPE_ENABLE_LIVE_PATH`). The rest needs nothing special: zero runtime
dependencies, and the CLI-contract test spawns `sys.executable -m widepipe`.
`widepipe/uv.lock` was stale against `pyproject.toml` (the `live` extra's
pywidevine was never in it); `uv lock` refreshed it.

The build-status paragraph above had drifted from the tree: it claimed 821 Jest
tests (the tree has 829) and described `npm run check` as `lint` + `test` when
the script is `inline` + `lint` + `test`. Re-measured here on 2026-12-08:
34 Jest suites / 829 tests, `npm run check` exit 0, `npm run build` green with
`sourceDigest` unchanged (dist reproducible), hub 100 pytest, scraper 396,
widepipe 155 passed + 7 skipped (658 collected by a root `pytest`), and the
docker fixture smoke test run end to end on this box for the first time —
Pong answered, cell 1 `status=200`, 393-byte licence, one content key, kid
match.

### 2026-12-06 — the porn-site barrier survey, and lane2 stops dying at the door

`docs/PORN_SITE_BARRIERS.md` maps what stands between a downloader and bytes on
twelve popular sites: TLS fingerprint gates (the Aylo stack cuts bare curl at the
socket), JS competence cookies (`fg_*`/`comp_detect`), universal age interstitials,
reCAPTCHA on the Aylo family + xhamster, a full Cloudflare managed challenge on
spankbang, token-gated stream URLs everywhere, JS-rendered listings, and — notably
— **no DRM on any free tier**. motherless.com is NXDOMAIN at the TLD: dead, not
blocked. AVN (porn.com) and xvideos share a backend. The survey drove one code
change: hub lane2 dressed as a real Chrome UA and answers a connection-level cut
with an optional `curl_cffi` impersonation lane instead of failing the item
(live-verified against pornhub/redtube; 3 tests).

### 2026-12-06 — the settings door, the hub in CI, and the pack key

The M-84 `updateSettings` door had no test at all; writing one caught a live
bug immediately: its `socks[45h]?` class accepted `socks4`/`socks5`/`socksh`
but **rejected `socks5h://`** — the exact scheme Tor Browser hands out — so a
pinned `torProxy` in that shape was refused on save. The class is now
`socks(?:4a?|5h?)?`, pinned by three tests (refusal is named in the answer and
never persisted; an accepted half of the same message still lands). The options
page no longer pre-writes the two door-owned keys to storage, so a refused
`hubUrl`/`torProxy` cannot persist behind the refusal. The hub's 89-test suite,
which CI never ran (the same debt the scraper package carried), now runs as a
CI step. `package.mjs` derives the CRX id from the pem's public half — hashing
the private-pem file directly derived a phantom id and rejected a perfect
match — and the recovered private key now lives at `keys/extension-key.pem`.
Verified 2026-12-06: 34 Jest suites / 821 tests, 89 hub pytest, lint clean,
`npm run build` + build-consistency green, signed CRX for the live id
`gofecpmebnbiioellhdpnfggeedmobgg`.

### 2026-12-06 — the tor download path, verified against a live Tor daemon

The first end-to-end tor download session on this box (Tor on 9050 + 9150, hub + Edge +
Tor Browser clients). What was broken, what was fixed, and how each fix is pinned:

- **Onion hub items carry a Tor route.** `hubEnqueue` only tagged `item.proxy` from the
  operator's `torProxy` option; unset (the default), an `.onion` item reached the hub
  untagged and the worker died resolving the name. `lib/hub-client.js` now resolves the
  worker's own SOCKS route (`currentTorSocks()`) for any onion url/urls and tags the
  item; a pinned `torProxy` still wins. `tests/hub-client.test.js` pins all three cases.
- **The hub can hold a Tor route without a flag.** `hub/config.json` accepts
  `"socks_proxy": "127.0.0.1:9050"` (`socks_from_config`, `tests/test_db_lock.py`); the
  `--socks-proxy` flag still wins. Without either, every onion item dies on DNS.
- **One hub per database.** Two `python -m hub` processes on one directory shared one
  SQLite file: both workers claimed the same rows and the loser logged `database is
  locked` 428 times. `acquire_db_lock` holds an OS lock on `hub.db.lock` for the
  process's life; a second live hub quits naming the holder's PID, and a dead hub never
  blocks its successor (`tests/test_db_lock.py`).
- **Every paired client keeps its origin.** `paired_origin` was a single slot: Tor
  Browser pairing overwrote the Chrome one and every Chrome route died on
  `bad-origin`. `AuthManager` now keeps a cumulative `paired_origins` set, persisted in
  config (`tests/test_auth.py`).
- **The session wall is named, not completed.** A session-gated onion player answers an
  anonymous `load.php?load=…` fetch with a 44-byte `Access error` page — which lane 2
  used to complete as a `.mp4`. Bodies ≤16 KB opening with `<` under a media URL now
  fail the item `not-a-file: markup body under a media URL` (`tests/test_lane2.py`).
- **The wall relays itself.** `startDownload` resolves the onion host's tab before the
  hub's cookie sweep; on a hub failure with the page still open,
  `relayOnionToPageLane` re-queues once through the page lane (`hubSkipped` keeps the
  row out of the hub forever after). `tests/background-functions.test.js` pins the
  relay-once, no-tab, and clearnet guards.
- **`bypass.py` over onion.** The native host already injects the resolved SOCKS route
  into the child env; verified live against an onion host. With no route answering, an
  `.onion` article now fails with a named message instead of a direct DNS round trip.

Verified this session: onion video bytes through 9050 and 9150 (widepipe transport and
hub worker), `yt-dlp --proxy socks5h://…` extracting an onion playlist, onion items
completing on the hub with `proxy: socks5h://127.0.0.1:9150`, both extension clients
paired and streaming, 805 jest + 89 hub + 551 widepipe/scraper tests green.

### Version 2.3.4
- **Videos on a cold worker are no longer snuffed before the sniffer wakes.**
  The 2026-11-25 00:29 BoyfriendTV attempt is the evidence: `card-click
  {started:2, clicked:true, control:"div", controlLabel:"Play video"}` in the
  host log and then nothing — no queue event, no download, no yt-dlp line. The
  popup wakes a player with a direct `tabs.sendMessage`, which does not start
  the service worker; the 2.5 s settle sends no runtime message either; and
  `getDetectedMedia` — the first message that actually starts the worker —
  lands after the manifest and the first segments have already flown past the
  `webRequest` listener. The popup now sends `ensureSniffer` first
  (`background.js` answers it only after `restoreDetectedMedia()`), so the
  listener is registered and the session cache restored before any player is
  woken, in both the single-page and all-tabs passes. The message-protocol
  test cross-checks the new edge as with every other action.
- **The queue call site passes the URL the naming code needs.** 2.3.3's
  shared-directory fix lived in `buildDownloadFilename`, but the queue call
  site never passed `url`, so the check could not see that a JustFor.Fans
  postkey is a directory two levels up the path — the 02:42 2.3.3 run still
  saved an album photo as plain `[819975a39806].jpg`. `primaryUrl` is now in
  the fields, and a new test drives two album photos through the real
  `addToQueue` and asserts both composed titles carry their per-photo
  stem-hash suffix.
- **Proven:** `npm run build` green end to end — lint silent, 17 suites / 482
  tests, zip and `dist/firefox` regenerated at 2.3.4, consistency digest
  agreeing. Live-observed before this build, and what motivated it: the
  2.3.3 run's `queue-junk "thumbnails"` lines (six of them) plus `profilepic`
  and `profile` junk confirm the 2.3.3 keyword fix works, and the same run's
  `[819975a39806].jpg` confirms the call site still needed this one. The
  BoyfriendTV retry is the open question — the sniffer-wake barrier is the
  structural fix for the observed shape, not a site-specific guess, but it has
  not been watched succeed on that page yet.
- The 2.3.3 → 2.3.4 bump is what makes `maybeSelfReload` pick up this worker
  on the next extension reload.

### Version 2.3.3
- **One album no longer lands as one filename.** A live 2026-11-24 run against a
  JustFor.Fans profile is what exposed it: a nine-photo album saved as nine files
  all named `Fitness_Mgs @ JustFor.Fans [819975a39806]` plus browser counters
  (`(1)`…`(4)`, then library-move counters on top), so the batch read as *one*
  download repeated nine times. The cause: JFF album photos live at
  `…/media/8/1/9/<postkey>/<album>/0001-<uuid>.jpeg`, and `deriveVideoId` walks
  the path from the tail — the dashed per-photo stem matches no id pattern, so
  the scan fell through to the 32-char hex **postkey** two levels up, an id
  shared by every photo in the album. `buildDownloadFilename`
  (`lib/media-naming.js`, inlined into `background.js`) knew this failure mode
  but only caught it when the id was the file's *parent* directory; it now
  detects the id naming **any** directory in the path and takes the identity
  from the file's own stem plus the URL hash, so the same album now saves as
  `… [0001-F-xxxxx]`, `… [0002-4-xxxxx]`, … — distinct at the source instead of
  at the browser's renaming stage.
- **`thumbnail` counts as site art now.** The queue junk gate
  (`SITE_ART_PATTERN`) matched `thumbs?`, which requires a boundary right after
  "thumb" — so JFF's `thumbnail-…` previews sailed past it and were only caught
  later by the byte floor, after the size probe had already fetched them. The
  alternative is now `thumbs?(?:nails?)?`, covering `thumb`, `thumbs`,
  `thumbnail` and `thumbnails`.
- **Log keys show the tail of the URL.** Every queue/dedup/junk host-log line
  carried `key: <url>.slice(0, 80)` — the *head* of a CDN URL, which shows only
  the host and the first directory, so a log line could not be matched to the
  file it described. `shortKey()` keeps the last 80 characters instead, where
  the file stem and album token actually sit.
- **Proven:** new tests pin all three — the JFF album shape producing nine
  distinct names (`tests/media-naming.test.js`), `thumbnail`/`thumbnails`
  tripping the gate and `shortKey`'s tail-slice behaviour
  (`tests/background-functions.test.js`). `npm run build` green end to end:
  lint silent, 17 suites / 480 tests, zip and `dist/firefox` regenerated at
  2.3.3, consistency digest agreeing. Known trade, stated plainly: the 100 KB
  scanned-image floor (`MIN_SCANNED_IMAGE_BYTES`) also junked one legitimate
  66 KB album photo in that same run — the floor exists for exactly those
  GUID-named previews it cannot tell apart by name, and the thumbnail keyword
  fix above removes the ones it could.
- The 2.3.2 → 2.3.3 bump is what makes `maybeSelfReload` pick up this worker on
  the next extension reload.

### Version 2.3.2
- **Failures now have a persistent, readable log.** `console.error` dies with the
  service worker, and the host log only carried what a code path chose to report —
  so a broken download was findable only if a human happened to have the worker's
  DevTools console open. `logFailure(where, error, extra)`
  (`background.js`) writes each wired failure to `storage.local` (which survives
  the worker restarts that make the console useless) with the code path that threw,
  the message, the top stack frames and the site-attached context (download id,
  url), and forwards the same line to the host log so the durable record on the
  share matches. The log keeps the last 100 entries, so one bad session cannot
  eat the quota; `logFailure` itself must not throw, so a broken storage store
  still leaves the console and host lines behind.
- **The sites wired:** worker startup (`initialize`), the queue processor
  (`processQueue`, with download id and url), the download engine's catch
  (`startDownload`, with download id and url), the yt-dlp start path
  (`downloadWithYtDlp`, with url), and the dispatcher's last-line catch
  (`message:<action>`), so a handler that throws without its own wiring still
  lands in the log named by the action that entered it.
- **The popup shows it.** Settings & tools gained a `🪲 Failures` row with a red
  count badge while entries exist (a silent break cannot hide under the toggles).
  Expanding it lists the 15 most recent entries — time, code path, message and
  context; **Copy log** puts the full log (with stacks) on the clipboard, and
  **Clear** empties it. Two new worker actions, `getFailureLog` and
  `clearFailureLog`, carry it; the message-protocol test cross-checks them as
  with every other action.
- **The `/gifs/<slug>` fix moved to where the build reads it.** The 2.3.1 crawl
  fix had edited `isVideoPageUrl` inside the inlined `lib/media-naming.js` block
  of `background.js` without touching the module file, so the first
  `npm run build` after that commit re-inlined from `lib/media-naming.js` and
  silently reverted it (three `/gifs/<slug>` tests failed against the rebuilt
  tree). The acceptance is now in `lib/media-naming.js`, the file
  `scripts/build-background.mjs` inlines from; the rebuild was verified line-for-
  line identical to the committed block apart from this fix.
- **Dead weight removed.** Nine message handlers no UI ever sent came out of the
  dispatcher: `checkStorageQuota`, `getQueueStatus`, `probeWithYtDlp`,
  `saveToRemote`, `saveToOneDriveToken`, `saveToGoogleDriveToken`,
  `scrapeAllVideos`, `toggleAutoMerge`, `toggleMemoryOptimization` (the storage
  quota check itself stays alive on its 5-minute alarm; `cancelCrawlCardsInTabs`
  also stays — untriggered from the popup, but fully exercised by test). Their
  orphans went with them: `DownloadEngine.getQueueStatus()`,
  `VideoScraper.scrapeMultiplePages()` and `VideoScraper.saveToOneDrive()`.
  OneDrive was the last zombie — the options checkbox said "Coming Soon", the
  inline upload path only ever read the Drive flag, and the only route into
  `saveToOneDrive()` was the dead case above — so the checkbox, the setting and
  the method are all gone, with the README's OneDrive mentions cleaned up
  alongside. Out of the tree as well: `tor-src.zip` (a stale zip of the tracked
  `tor/*.mjs`), `.lint-out.txt` (a v2.2.2 lint capture), `pub.der` (the public
  key already embedded in `manifest.json`), `HERMES_DEBUG_REPORT.md` (a
  one-off agent report whose "nothing left outstanding" the stray `.xpi`
  falsified), `POINT-THIS-PC-HERE.cmd` (moved to `scripts/`, where the other
  provisioning scripts live), the `media-out/` test downloads, the 564 KB
  `native-host/host-stderr.log`, `native-host/__pycache__/`, and the legacy
  second extension id in the native-host manifest (the committed key derives
  `gofecpme…`; the other id predates the key and never matched this build).
  `icons/README.md` no longer claims the shipped PNGs are missing.
- **Proven:** 7 new Jest cases in `tests/failure-log.test.js` pin persistence
  (path, message, stack, extra), the 100-entry cap keeping the newest, the
  get/clear round-trip through both the direct functions and the dispatcher,
  survival of a broken storage store, and the presence of every wired site.
  `npm run build` is green end to end — lint silent, 17 suites / 478 tests,
  `dist/firefox` regenerated at 2.3.2, consistency test agreeing, worker-load
  probe `TOP LEVEL OK`. Not yet observed on the share: a real failure row in the
  popup — the version bump (2.3.1 → 2.3.2) is what makes `maybeSelfReload` pick
  up this worker on the next extension reload.

### Version 2.3.1
- **A listing no longer has to look like a listing.** Version 2.3.0 opened the crawl only when
  the tab's own address passed `looksLikeListing`, so a site root, a niche landing page or a
  tag URL that redirects to the app shell all produced a `card-click` line and then nothing.
  The address is now one of two proofs: `content.js:627-657` answers a new `collectMediaLinks`
  message by reading the **rendered** page - every `a[href]`, resolved with `new URL(raw,
  window.location.href)`, http/https only, hash stripped, keeping only links whose pathname matches
  the media shapes (`isMediaForPath` at `content.js:17`: a `watch|view|videos?|embed|shorts/` segment
  or an `.mp4|.webm|.m3u8|.mpd` suffix), deduped by `origin + pathname` and capped at 60.
  `popup.js:401` sets `LISTING_DOM_FLOOR = 6`: one clip on a page is content, a handful of media
  hrefs is a card listing. `popup.js:414-429` asks the tab, accepts the answer only when the page
  is not itself a media page, and hands the links to `crawlCardsInTabs` alongside the URL, so
  `crawlListing` is now `listing || domLinks.length > 0`.
- **Why the answer comes from the DOM and not the fetch.** `curl` of
  `https://www.redgifs.com/tag/teens` returns HTTP 200, the listing's own
  `<title>Teens Porn GIFs | RedGIFs</title>`, 11,410 bytes (2,977 over the wire compressed), and
  **zero** occurrences of the substring `watch/`: the only anchors in that HTML are favicons, a
  `site.webmanifest`, and `preconnect` hints to `api.redgifs.com`, `media.redgifs.com` and
  `userpic.redgifs.com`. RedGIFs builds its cards in JavaScript, so the static fetch was never
  blocked or interstitial-ed - it simply had nothing to extract. The DOM probe sees what the
  browser drew.
- **The DOM links are held to the same standard as the fetched ones.** `collectCardCrawlLinks`
  (`background.js:6434`) takes `suppliedLinks`; when present it skips the fetch entirely, then applies
  the guards the static pass already used - `link.origin !== page.origin`, `SHARE_HOST_PATTERN`,
  `!isVideoPageUrl(link)` - so a related-strip link to another host, a share link, or a non-media
  path is dropped before a tab opens. `pageKey` drops the page's own URL from its own crawl.
  The `card-links` line gained a `via` field: `{"pageUrl":"...","via":"dom","links":5,"total":2,...}`
  or `"via":"fetch"` when the page answered with nothing and the old path ran.
- **A card page does not become a crawl of its related strip.** `collectMediaLinks` also returns
  `own`, whether `window.location.pathname` is itself a media path; `popup.js:419` refuses the DOM
  route when `own` is true. Without that, watching one clip on a page like `/videos/<slug>` would
  queue every other clip the page links to.
- **RedGIFs share links can be an API endpoint, and that endpoint was what got downloaded.**
  `redGifsFileFor` (`background.js:6249`) maps any URL matching
  `api.redgifs.com/v2/gifs/` to the CDN `.mp4` through the existing `redGifsMediaUrl`, logs
  `redgifs-resolve` with `{from,to}` (or `{from,error:"resolve failed"}`), and returns the original
  URL when the resolve throws, so a failed lookup degrades to the pre-2.3.1 behaviour instead of
  losing the link. It runs in `addToQueue` (`background.js:2794-2799`, which copies `downloadOptions`
  rather than mutating the caller's object) and in `startYtDlpDownload`'s link loop
  (`background.js:5583`), which covers the internal-engine and multi-clip paths too. Because
  unwrapping happens **before** the queue entry is built, `canonicalKey`, `videoId`, the filename and
  the extension all derive from the real media file - previously a RedGIFs task stored the JSON URL
  and only swapped to a file inside the `case 'download'` handler, which the download-manager path
  reached and the fallback queue path did not. That redundant swap is gone.
- **What is proven, and what is not.** Six new Jest cases pin the behaviour: DOM links are crawled
  without a listing fetch and a throwing fetch is never reached, an empty DOM answer falls back to
  `via: 'fetch'`, a site root becomes a crawl at 8 rendered cards, a card page's strip is refused, and
  two queue cases assert the stored URL is `https://media.redgifs.com/<slug>.mp4` for both a single
  task and every element of a `urls` array. `npm run build` is green end to end - lint silent,
  16 suites / 440 tests. Not yet observed on the share: a live `card-links` line with `via: 'dom'`,
  and a RedGIFs clip actually landing in `\\10.254.46.1\A\Downloads` after this bump. The reading that
  the failed RedGIFs row reached the download via the internal-engine fallback - and therefore missed
  the `case 'download'` swap - is inferred from the `yt-dlp.mp4` label and the message text, not read
  from the queue row.
- **Why the version bump matters here:** `maybeSelfReload` (`background.js`) restarts the service worker
  when the manifest version changes, which is what makes a share sync plus tile reload take effect
  without restarting Chrome.
- **A row that queued nothing used to say "Queued", and that was a lie.** Clicking a detected
  clip whose asset the persistent index already claims reached `addToQueue`'s dedupe stop, which
  `return null`s without starting a fetch, without a download record, and without a line in the host
  log; the popup replaced the button with the same `Queued` label it uses for real work, so a click
  that queued zero bytes read as a job that had gone missing. `popup.js:1191` `queueOutcomeLabel`
  now names the outcome the worker actually returned - `Queued`, `Already in library`, or `Not
  queued`, with the variant detail joined as `Already in library: 720p` - because `queueMedia`
  (`popup.js:1198`) and `queueItem` (`popup.js:1229`) return `{id, deduped}` and `case 'download'`
  (`background.js:6892`) answers with `deduped`. The Single button's status line was the same lie
  when every link was skipped: `startSingleVideo` (`popup.js:390-396`) now shows
  `Already in library - <url>` instead of `Downloading via yt-dlp -> <dir>` when
  `startYtDlpDownload` (`background.js:5616`) returns `skippedAll`.
- **Both silent stops now leave a line in the host log, and a second click gets one forced
  re-request.** `addToQueue` logs `queue-dedup` with `reason: 'index'` or `reason: 'record'`
  (`background.js:2851`, `:2871`) and `queue-force` when the bypass fires (`:2830`), so the path that
  queues nothing is now as visible as the path that queues something. Each row and each Single session
  grants itself exactly one `force` after a dedupe answer (`retryForced` at `popup.js:1338`,
  `singleRetryForced` at `popup.js:380`), which `startYtDlpDownload` honours by skipping the index
  (`background.js:5602`) while still deduping against live records - a pending record is real work
  already running, so it stays deduped. Bulk and crawl-driven paths never send `force`.
- **Proven, not yet observed:** two new Jest cases (now 16 suites / 443 tests) pin that a forced
  re-run reaches `downloadWithYtDlp` with `force: true` and that `queueOutcomeLabel` returns the five
  outcome strings; `tests/background-functions.test.js` asserts the two `queue-dedup` sites, the
  `queue-force` site, and the index bypass exist in the shipped source. Not yet observed on the share:
  a live row labelled `Already in library` and the matching `queue-dedup` line after a real click. The
  specific claim that a RedGIFs clip was already on disk is read from the file itself (23,228,578 bytes,
  sidecar `sourceUrl` matching the clicked CDN URL) and a `200` HEAD against that URL, not from the UI.
- **The status lines now name the folder the files land in.** A queued clip that the worker relocates
  off the browser download folder left `chrome://downloads` and `C:\Users\USERPC\Downloads` both empty
  while the popup still said `Queued 1`, which reads as a download that vanished. The finished row has
  carried the path for a while (`download-path` at `popup.js:1772`, built from `savedPath`), but nothing
  named the destination while work was running or after it stopped. `nativeStatus` now answers with a
  `library` field beside the tool versions (`background.js:7026-7027`), taken from the existing
  5-minute-cached `hostLibraryTarget()` (`background.js:277-289`), so no second probe joins the click
  path and a host that cannot answer still costs nothing. `popup.js` keeps that value at module scope
  (`:11`, set from the probe at `:828`) and prints it where status is read: the tools line under the
  header (`· library \\10.254.46.1\A\Downloads`), the queue summary toast (`:696`, `Queued 2 items ->
  \\10.254.46.1\A\Downloads`), and the completed header (`:1567`, `Idle - 3 finished -> ...`). When the
  destination is unknown, nothing is added: a host that will not answer makes "it went to the browser
  folder" a guess rather than a fact.
- **Proven, not yet observed:** five new Jest cases (now 16 suites / 448 tests). The popup harness boots
  with `nativeStatus.library` set and asserts both the tools line and the queue toast carry the share
  path, and that a probe without a `library` key leaves the tools line exactly as it was;
  `tests/background-functions.test.js` drives `nativeStatus` through the mocked host port and asserts the
  last two host actions are `ping` then `libraryTarget`, that the reply carries `library`, and that a
  dead host leaves the field unset. `npm run build` is green end to end - lint silent, Jest 16 suites
  / 448 tests, `dist/firefox` regenerated, consistency test agreeing. Still not observed on the share:
  the worker running in Chrome predates this change (no `worker-start` line after the 10:39:58Z restart),
  so no real click has yet displayed the new suffix, and the completed-header wording is pinned by source
  only, because the popup harness cannot deliver a worker status message.
- **The progress bar now tracks bytes, not chunk boundaries.** A queued clip that needs 60 MB showed
  `0%` for the whole body and then jumped, because progress was only ever computed when a chunk finished.
  Chrome hands the response body back as a live stream, so one reader loop
  (`readBodyWithProgress` at `background.js:131-163`) now assembles the same `ArrayBuffer` while reporting
  where the download is. It is wall-clock throttled (`PROGRESS_TICK_MS` at `:129`) because a 4 KB read loop
  over 60 MB is thousands of reads, and it re-arms the fetch timeout before every read (`response.keepAlive
  = arm` at `:233`) so a slow-but-progressing body is not killed by the window armed when its headers
  arrived. Responses with no observable body fall back to `arrayBuffer()`, which is the path every existing
  test mock takes. `tickProgress` (`:181-189`) posts `progress` clamped to 99.9 plus `bytesDone` and
  `totalBytes`, so a mid-flight tick can never claim completion. Every fetch path feeds it: the chunked
  engine (`:4305-4320`, byte-accurate because a ranged request already knows its `startByte`, and holding to
  the honest `chunkIndex / totalChunks` floor when no total is declared anywhere), and `fetchArrayBufferWithRetry`
  (`:3373`), which is what HLS (`sendProgress` partial fold at `:3825`), DASH (`dashTick` at `:4115`) and
  segment-list downloads (`segmentTick` at `:4195`) go through.
- **The popup paints those ticks once per frame instead of once per message.** A 50 MB body streamed in
  8 KB reads is thousands of messages per second, and the old handler answered each one with a full row
  rewrite that printed a whole-number percentage. The bookkeeping sits at `popup.js:1521-1543`:
  ticks merge per row (`mergeTick`, `:1530`), so a worker label cannot blank out the byte counts an earlier
  tick reported or the other way round, and a queued batch re-announcing its rows at 0% drops the previous
  video's byte counts rather than reading as already-half-downloaded. Repaint is coalesced through one
  scheduled frame (`scheduleTicks` `:1645`, `flushTicks` `:1612`, `applyTickRow` `:1585`), so the bar animates
  without the popup thrashing the DOM. `formatTick` (`:1542`) renders
  `downloading · 12.5% · 512 KB / 22.2 MB · 2.1 MB/s · 00:31 left`, switching to `saving` at 100% so a
  full bar is not mistaken for a running transfer; yt-dlp's own speed and ETA strings pass through
  unformatted because reformatting them would contradict the tool's numbers, and the built-in engine's rate
  is derived from two byte samples (`ratePerSecond` `:1566`), which returns 0 for a gap under the tick window
  so a stalled stream reads as stalled quickly. `downloadComplete`, `downloadFailed` and `downloadSkipped`
  each drop the id from that bookkeeping (`:2128-2146`), which matters because the page-resolution retry
  sends a tick and then a skip, and without the cleanup a skipped row would keep saying `downloading`.
- **Proven, not yet observed:** seven new Jest cases (now 16 suites / 455 tests). `tests/background-functions.test.js`
  drives `downloadChunk` through a mocked 206 body whose two reads are 300 ms apart and asserts three
  `downloadProgress` messages with `bytesDone` 512 then 1024 against `totalBytes` 4096, that no tick exceeds
  99.9, and that a response with no readable body still downloads; the source-level case pins the throttle
  and the `keepAlive` hook so neither can be optimised away unnoticed. `tests/popup-ytdlp-fallback.test.js`
  exercises `formatTick`, `mergeTick` and `ratePerSecond` directly and asserts the old
  `downloading - ${request.progress` wording is gone. `npm run build` is green end to end - lint silent,
  Jest 16 suites / 455 tests, `dist/firefox` regenerated, consistency test agreeing. Still not observed:
  the worker Chrome is running predates both this change and the library-path suffix (no `worker-start`
  line after the 10:39:58Z restart), so no real click has yet shown a creeping bar, and the completed-row
  and header wording is pinned by source assertions only.
- **Scanned page art is waved off, not saved.** A gallery crawl queues every image the sniffer
  saw, and a busy gallery is paved with the site's own chrome, which is how a bulk queue could report
  items added while the library filled with 30 KB SVGs instead of content. Two gates decide, and both
  hold only work that arrived from a scan. `SITE_ART_PATTERN` (`background.js:5547`) matches brand
  words as a **whole path segment**: `/gallery/of-logo-b.jpg`, `/icons/close.svg`,
  `/skin/cky-placeholder.svg` and `/user/profiles/123/profile.jpg` are chrome, while an album photo
  merely filed under `/photos/logo2/` and a dog called `small-dog.jpg` are not. `gallery` and `media`
  stay off the list because on a photo-first site those directories *are* the content.
  `MIN_SCANNED_IMAGE_BYTES = 100 * 1024` (`:5555`) catches the GUID-named thumbnails that carry no
  word at all, and it is enforced inside `runHttpDownload` at `:3514`, immediately after the existing
  magic-byte gate - the one place the size probe has already answered, because a DOM-collected image
  has no size at queue time. It runs before a single byte is written, and a server that hides
  `Content-Length` answers 0, which saves rather than guesses.
- **`scan` is the flag that carries intent.** `kind` in `downloadOptions` is only `media`/`page`, so
  it could not distinguish a scan from a pick; `addToQueue` now reads a new `scan: true`, set at the
  five scan-derived queue sites (DOM scraper, regex scraper, crawl sniff map, `queueCardMedia`,
  the auto-download winner) and copied onto the task record (`:3023`). The keyword gate sits at
  `:2898`, after the canonical key is derived and before the persistent index is consulted, so a
  waved-off logo costs one line in the host log rather than a queue slot. Everything else - a popup
  row's Download button, a variant retry, a fallback re-queue - keeps its bytes whatever they weigh,
  and `force` outranks both gates. The crawl merge also drops site art unconditionally now
  (`junkDropped`, logged with the `scrape-all-tabs` line), where previously it only stripped icons
  from tabs that produced no media at all.
- **The popup says which gate fired.** `junk` rides back on both queue responses, `queueOutcomeLabel`
  (`popup.js:1204`) reads `Site art skipped (logo)`, a bulk status line appends
  `- 3 items site art skipped` (`:698`), and a queue where nothing new landed names the reason
  (`Nothing new to queue - 4 items site art`) instead of implying the library already had them.
  A byte-floor skip paints its row `Small image skipped` rather than a bare `Skipped` (`:2175`), and
  the worker posts `queue-junk` (keyword) and `image-junk` (size in bytes) host events, so the claim
  is checkable from the other end of the share.
- **Proven, not yet observed:** seven new Jest cases (now 16 suites / 462 tests) in
  `tests/background-functions.test.js`: the keyword list is asserted segment-by-segment against real
  shapes, `addToQueue` is driven with `scan: true` (returns `null`, sets `report.junk`), with `scan: false`
  and with `force` (both queue, and the record carries `scan`), and `runHttpDownload` is driven past a
  mocked header of 42 KB, 0 bytes and 570 KB to show the floor drops only the scanned 42 KB case and
  stops before `downloadChunkWithRetry` is ever called. A source-level case pins the unconditional crawl
  drop and the count of `scan: true` opt-ins, so a new scan site cannot silently skip the gate. What is
  **not** observed: no live Chrome click has yet produced a `queue-junk` line, and the 570 KB and 866 KB
  GUID jpgs already sitting on the share are above the floor and predate this change, so they are
  deliberately left alone. A deliberate bulk `kind: 'image'` queue counts as a scan, so an album photo
  under 100 KB in one is waved off - the row button is the way to keep it.

### Version 2.3.0
- **A card crawl now leaves one line per stage in the host log.** The crawl used to
  swallow its own failures: the `runCardCrawl` catch was a `console.warn`, which is invisible
  to anyone not sitting at that browser, so a listing that threw, a content script that never
  answered the wake, and a card page that genuinely holds no media all looked the same from
  the other end of the share. `background.js` posts a `logEvent` per stage over the existing
  `logNativeEvent` channel - no new host action, the host switch stays at 13 actions:
  `card-links` (how many links the listing held and which ones were chosen), `card-page` (the
  tab id and URL it opened), `card-wake` (whether the content script answered, whether the
  sniffer started, how many dialog controls it saw), `card-media` (sniffed count versus scraped
  count, plus a sample of the URLs), `card-queued` (candidates, queued, rejected, queue ids),
  and `card-failed` carrying a `stage` of `card` or `listing` when either throw happens.
- **The line reads**
  `2026-11-19T03:23:44.921Z [event] card-page {"pageUrl":"https://www.redgifs.com/users/someuser/likes","requested":"https://www.redgifs.com/watch/example-card","tab":199294}`
  - label `event`, event name, then the JSON `detail`; the timestamp is UTC while this box runs
  at UTC+2, which is worth knowing when correlating against a manual test.
- **The page side logs only the click.** `content.js` grew a `logDiagnostic` helper that
  fire-and-forgets `chrome.runtime.sendMessage({ action: 'logDiagnostic' })`, and the worker
  turns that into a `card-click` line naming the control's tag and `aria-label`, whether the
  wake started, and the page URL. Detection is deliberately not logged there: a content script
  posts on every ordinary browse, and the 500-append rotation in `host-stderr.log` would bury
  every card line under traffic that has nothing to do with the crawl.
- **Every `detail` is bounded before it leaves the browser.** `boundedSample` in
  `background.js:302` keeps 12 strings at 200 characters each, upstream of the host's own 4096
  character clip and its rotation, because one inline `data: URL` once turned a single diagnostic
  line into a 6.6 MB file (the Version 2.2.6 note).
- **Verified, and what is not.** Host half verified end to end: `node native-host/host.js` fed
  one length-prefixed `logEvent` frame appended the line above to `host-stderr.log` and replied
  `{"requestId":"r-probe-log","success":true}`. Worker half verified by a Jest test that records
  native-port posts and asserts the five stage names in order
  (`tests/crawl-cards-tabs.test.js`), which must run on real timers: under fake ones the Tor SOCKS
  probe in front of the first native post never notices its reply and no stage line is recorded.
- **The browser half is now verified on the box that reads this log.** Chrome loads the unpacked
  copy from the share (`P:` = `\\10.254.46.1\A\ablierated-media-downloader`), so `npm run build`
  alone changes nothing the browser runs. The files were copied there - 92 compared,
  `identical files=92 differing=0` - the tile was reloaded in `chrome://extensions`, and Chrome's
  own host process appended `worker-start version 2.3.0 host reachable` twice to
  `native-host\host-stderr.log`. That log is the share copy's, not this folder's: the peer `L:`
  drive does not exist on this machine, and the earlier reading that "no UNC resolves" was a
  shell-quoting collapse of the doubled leading backslashes, not a dead share. Clicking a card on
  a live page then produced a `card-click` line in the same file, so the page → `logDiagnostic` →
  worker → host-log round trip works with the artifact Chrome actually loads.
- **What these lines still could not show you then.** `card-links` reported `links: 0` for
  `https://www.redgifs.com/tag/teens`, and this entry first blamed Cloudflare. That was the wrong
  cause: the same URL measured again returns HTTP 200 with RedGIFs' own listing title and 11,410
  bytes of app-shell HTML that contains no `watch/` substring at all. The listing is built in
  JavaScript, so a raw fetch has no card links to extract - nothing was blocked. The two `card-click`
  lines for `https://www.youporn.com/` with no `card-links` had a different cause again: the crawl was
  gated on the tab URL passing `looksLikeListing` (`popup.js:361-376`: `/search`, a `/c|best|tag|studios|
  pornstars|channels/<slug>` segment, or `/watch/<≤6 alnum>`), and a root route is false by design even
  after the age notice is dismissed. The **Include media from linked pages** checkbox is not the switch
  for this: `popup.js:721-730` feeds it to `collectFromLinkedPages` → `action: 'scanLinks'`, a different
  path that writes none of the `card-*` lines. Version 2.3.1 removes both stops: the rendered DOM now
  vouches for a listing, and the `links>0` stages became reachable from a root URL.

### Version 2.2.9
- **The version on disk is now the version that runs.** This extension is loaded UNPACKED
  from a network share, so an edit landed on disk while the service worker kept running the
  old code until someone pressed Reload in `chrome://extensions` - three separate "it is
  still dead" reports were that and nothing else. `onInstalled` now calls
  `chrome.runtime.reload()` for a version it has not already reloaded for, with the marker
  written to `chrome.storage.local` *before* the restart so the replacement worker does not
  reload again; Chrome can re-fire `install` after reloading an unpacked extension, and an
  unguarded reload is a restart loop that starves the download queue. A reload mid-download
  drops the worker's in-memory task map, which is the same shape as a worker death, and the
  size-and-path receipt plus `statFile` expiry re-queue the asset on the next pass instead
  of losing it.
- **The host log says which version was running.** `initialize()` writes a `worker-start`
  event carrying `chrome.runtime.getManifest().version`, and the native host log outlives the
  worker that wrote it, so "the worker is still 2.2.2" is now a line in a file rather than
  an argument. Skipped in Tor/Gecko builds, which have no host.

### Version 2.2.8
- **Detection no longer depends on when the service worker started.** The sniffer map
  can only ever contain traffic that happened after the worker began, so a tab opened
  before an extension reload had nothing recorded and scored as an empty tab - that is
  the measured "Detected 3" out of 16 open tabs. The all-tabs pass now reads each page's
  own network history (`performance.getEntriesByType('resource')`) plus its `<video>`/
  `<audio>`/`<source>`/`og:video` elements through one injected collector, which needs
  no content script and no settle wait. `blob:` and `data:` URLs are skipped because the
  downloads API cannot fetch them. The host log line gained `harvestedTabs`/`harvestedItems`
  so the next report can say which layer produced which candidate. Technique taken from
  Video Download Helper's per-tab media history (`content/history.js`); reading Chrome's
  own timing entries instead of building a listener-fed list is the cheaper answer.
- **A dedup claim is now a receipt.** Index entries used to store only `{status, at}`,
  so `addToQueue` waved an asset off forever on the strength of a key that could stand
  for a download that failed, a relocate that never ran, or a file deleted by hand. Entries
  now carry the artifact's `size` and `path`, a completion write records them, and a
  claim is checked against the real file through the new `statFile` host action:
  `exists: false` or a 0-byte file re-queues the asset and logs `dedupe-stale`. A
  `pending`/`downloading` entry older than 30 minutes is expired rather than trusted,
  and a host that cannot answer is never read as evidence the file is gone.
- **`Title.m4s.mp4` is fixed at the naming layer.** `.m4s` (ISO fragmented-MP4 segment)
  and `.ism`/`.mss` (Smooth Streaming) describe what the URL pointed at, not the container
  that arrived, so keeping the stem and then appending the container default stacked
  two extensions. Stream stems are stripped when the content type is unmappable - the
  same rule yt-dlp calls `clean_ext`.
- **Host protocol grew a thirteenth action** (`statFile`), and `success: true` with
  `exists: false` is deliberately a fact rather than a failure, matching `libraryTarget`'s
  shape, so the worker can tell "the library does not have this" from "this machine has
  no host".
- Verified: 16 jest suites / 426 tests green, including the injected collector run in a
  bare context to prove it closes over nothing, and a live probe of the real launcher
  that confirms the `statFile` shapes over the length-prefixed protocol on both a local
  file and the library share.

### Version 2.2.7
- **The summary tiles stopped counting the display window.** `active`/`finished`/`failed`
  were counted from the list Chrome sends, which carries at most 8 finished rows, so
  "finished" could never pass 8 and `skipped`/`cancelled` rows appeared in no tile at all -
  a run that waved off 21 duplicates read as "3 finished, 0 failed" under a heading of
  "Detected 24". The worker now sends `statusCounts` for every record it holds and the
  tiles use them, with a `dupes` chip for content already in the library.
- **"Nothing new to queue" says who waved the items off.** `addToQueue` returned null for
  both an index hit and a real failure, so the popup guessed. It now accepts an optional
  report and the `download` response carries `deduped: 'index' | 'record'`, so the status
  line can say `Nothing new to queue - 3 items already in library` instead of a bare
  assertion, and name items the worker actually rejected.
- **An existing record no longer counts as queued.** The duplicate-record path returned
  its id, which the popup counted as `Queued 1` while nothing started.
- **Idle header says Idle.** With 0 active and 0 failed the header read "Active"; it now
  reads `Idle - N finished, M already in library`.

### Version 2.2.6
- **"All tabs" no longer scores dead tabs as empty.** A tab that was open before the
  extension reloaded has no content script, so its DOM half of the scrape vanished and
  the sniffer had nothing for it - 16 open tabs produced 3 results and the pass looked
  broken. `scrapeAllTabs` now injects `content.js` into tabs the sniffer knows nothing
  about (all frames, top-frame fallback), waits `SNIFF_SETTLE_MS` for the re-sent
  `mediaDetected` messages, and then reads the sniffer. Healthy tabs are left alone.
- **The pass reports why it found what it found.** `scrape-all-tabs` now logs and returns
  `injectedTabs` and `emptyTabs` next to `scanned`/`found`, so "3 of 16" is answerable
  instead of arguable.
- **One diagnostic line can no longer be 6.6 MB.** A `download-start` event carried the
  whole base64 of a `data:` URL and turned the 256 KB host log into a 6.9 MB single-line
  file nobody could read over SMB. `logDiag` clips every line at 4096 chars and rotates
  the log every 500 appends, not only at host start.

### Version 2.2.5
- **Downloads reach the library without a settings change.** When the user has not chosen a
  location, `pickDownloadFolder` asks the native host for the library target and moves the
  finished file there, so the file gets indexed, deduped and organised instead of sitting in
  the browser's download folder where the index never looks. The answer is cached for five
  minutes per service-worker session. The options page now has a "Use The Library Folder The
  Companion Tool Reports" checkbox, on by default, that writes `autoLibraryTarget`; untick it
  for the old behaviour of keeping the file in the browser's own folder.
- **The destination is a filesystem fact, so it lives with the filesystem.** The target is
  the first line of `native-host/library-target.txt`, or `ABLIERATED_LIBRARY_TARGET`, and the
  host returns the first candidate it can actually write. A browser has no mount table and no
  fs API, so a path typed into a settings box is wrong on every machine that does not spell
  the share the same way; the host is the only component that can check. UNC is the form that
  survives, because a mapped drive letter exists only inside the session that mapped it and
  Chrome spawns the host outside that session. Writability is a probe file that is deleted
  before the reply, because `fs.accessSync(W_OK)` lies on a read-only SMB mount.
- **The machine that ran a download can be read from the other end of the share.** The host
  gained a `logEvent` action, and the worker records `download-start`, `download-complete`,
  `moved`, `move-failed` and `scrape-all-tabs` into the log it already keeps
  (`native-host/host-stderr.log`, rotating at 1 MiB). A file that silently stayed in the
  browser folder is now distinguishable from a download that never started, which is the
  difference between "the scraper found nothing" and "Chrome refused it".
- **A bulk scrape says what happened.** The popup used to swallow the error and report
  "Nothing new to queue", which is the same sentence as an empty result. It now distinguishes
  an unreachable service worker, a scrape that never answered inside the budget, and partial
  tab coverage.
- **"Native host unavailable" was a launcher problem, not a code problem.** The batch
  wrapper looked for node at `C:\nvm4w\nodejs\node.exe`, which does not exist on this machine,
  and otherwise fell back to bare `node` on PATH. Chrome spawns the host with its own
  environment, and that PATH carries only the system folders, so the wrapper exited 9009 with
  "'node' is not recognized" and the host never started. It now resolves node from absolute
  locations (`ABLIERATED_NODE_PATH`, `C:\Program Files\nodejs`, `C:\nvm4w\nodejs`,
  `%LOCALAPPDATA%\Programs\nodejs`, `%ProgramFiles(x86)%\nodejs`) and, when none of them
  exist, writes the reason to `native-host/host-launcher.log` - stdout at that point is the
  browser's message pipe, so stderr is the only channel nobody else is holding.
- **ffmpeg is named, not guessed.** `native-host/tool-paths.txt` carries absolute
  `ffmpeg=`, `ytdlp=` and `python=` entries, read before the hardcoded candidates and the
  PATH walk. The only ffmpeg candidate used to be `A:\HypnoForge\tools\ffmpeg.exe`, a drive
  letter that is not mapped in the session Chrome spawns the host in, so `ping` answered
  `ffmpeg: null` and the popup said "ffmpeg is not runnable" while a working ffmpeg sat two
  folders away. Every host launch now logs the node, ffmpeg, yt-dlp and python paths it
  resolved plus the PATH it was handed, so the next report of a missing tool is readable
  from the other end of the share instead of arguable.
- **`register-native-host.ps1` gained `-LibraryTarget`, `-AsUNC`, `-FfmpegPath`,
  `-YtdlpPath` and `-PythonPath`.** The last three write `tool-paths.txt`. `-AsUNC` rewrites
  the launcher path through the drive mapping and refuses to register a path it cannot verify,
  because a dead launcher path fails the whole host with no message anyone sees. Both
  configuration files are gitignored: they are machine facts, and `host.js` falls back to
  its candidate list and a PATH walk when they are absent.

### Version 2.2.4
- **The scraped record survives the browser.** A move to an absolute folder now writes a
  `<media stem>.json` sidecar beside the file: title, site, page URL, source URL, id, kind,
  tags, thumbnail URL, size and download time, plus the final path and the moment it landed.
  Before this the description of a download lived only in the extension's IndexedDB, which is
  gone when the profile moves or the service worker restarts, so the library folder held an
  opaque blob with no way to recover what it was. The sidecar shares the media stem, so a name
  index lists the pair together and a media-only dedupe pass still counts one item per download.
  A move with no metadata writes nothing, and a failed sidecar write never fails the move.
  This covers the chunk engine, which fetches bytes itself; the yt-dlp path writes its own
  record instead, and with `storageLocation: "browser"` there is no move and no sidecar.
- **yt-dlp writes its own record too.** `--write-info-json` joins the metadata flags, so the
  yt-dlp path leaves `<file>.mp4.info.json` even where no cover can be embedded (webm, opus,
  VP9, AV1) and on a box with no ffmpeg at all, where `--add-metadata` cannot run.
  `embedMetadata: false` still writes nothing.
- **"All pages" scrapes six tabs at a time.** The pass was sequential, so one wall-clock budget
  covered a dozen tabs out of dozens and the rest silently vanished. Six workers is where Chrome's
  own per-origin connection limit stops helping. Results merge in tab order, so the dedupe winner
  is the earliest tab rather than whichever worker finished first. The popup now sends its own
  `budgetMs` and waits 3 s past it, so the worker's partial answer — carrying the tab count —
  wins the race instead of the popup timing out and discarding the scrape.
- **The name-index walker takes its root as an argument.** `--walk`, `--prefix`, `--db`,
  `--status`: a machine that reaches the share as `L:\` rather than `A:\` can refresh the same
  index, and rows stay stored under the canonical prefix, so refreshing through a different
  mapping neither rewrites every row nor splits one file across two spellings.

### Version 2.2.3
- **A drive-rooted download location is now a real destination.** `chrome.downloads.download`
  may only write inside the browser's own download folder, so a location like `C:\Media\Video`
  used to be flattened into a mirror folder under Downloads (`Media/Video`) and whatever watches
  the real folder — a library, an indexer, a sync client — never saw the file. `pickDownloadFolder`
  now returns a `move` mode for drive-rooted paths: the file is written at the download root and
  then relocated by the native host, which added a `moveFile` action (create the target folder,
  rename, and fall back to copy-then-delete when the two folders sit on different drives).
  No browser API can do this: Chrome 157's own downloads schema lists `removeFile`, which deletes
  the file, and has no `moveDownload` at all, so the manifest no longer declares that permission
  and Chrome does not report an unrecognised grant in `chrome://extensions`. Without the host
  installed, or on a failed move, the file stays in the download folder rather than being lost.
  The move covers every download that goes through the download engine; a handful of direct saves
  (inline data, article text) still write straight into the download folder.
- **"Download all tabs" read only the sniffer.** The tabs scope asked for `getAllDetectedMedia`,
  which is what each tab's player happened to request during this service-worker session: a tab
  nobody scrolled, or whose player never started, contributed nothing — and `scrapeAllTabs`, the
  handler that also reads each tab's HTML, had no caller anywhere. The scope now calls it, merges
  both sources by URL, and drives the lazy loader on listing pages. The pass is bounded by a
  wall-clock budget (25 s in the worker, 20 s in the popup) and reports `partial`, because dozens
  of sequential page fetches used to outlive the popup that asked for them and the result was
  discarded with the popup.
- **A lone HLS fragment could win the ranking.** Below three segments the reconstruction pass
  does not run, and the fallback ranking did not exclude fragments, so one 8-10 second `.ts`
  segment became the "best" stream for a tab and landed on disk as `<page title>.ts` — a file
  that reads as missing or broken. A complete stream now beats any fragment; when fragments are
  all the tab ever requested they are kept and labelled `partial: N segment(s) only`.

### Version 2.2.2
- **Three record actions called a method the engine never had.** `retryDownload`,
  `removeDownload` and `clearFinishedDownloads` called `downloadEngine.deleteDownload`,
  which exists only on `DownloadStorage` — a synchronous `TypeError` that no `.catch`
  on the call site could catch. **Clear finished** answered `{success: true, count: 0}`
  and deleted nothing; **Retry** queued its retry and then reported failure;
  **Remove** never reached its dedup forget. The tests hid it by stubbing the missing
  method onto the engine themselves, so the three now stub `storage.deleteDownload`
  and the engine delegates.
- **fMP4 HLS with a separate audio rendition destroyed its own video.** The mux output
  name came from `videoPath.replace(/\.(ts|m2ts)$/i, '.mp4')`, and a CMAF stream's
  staged video is already `.mp4` — so ffmpeg was told to write into the file it was
  reading (`-y` truncates first) and the host's failure cleanup unlinked it. The
  merged file could be garbage *or* gone. The output now moves to
  `<name>.muxed.mp4` when it would collide, and the host refuses a mux whose output
  names one of its inputs.
- **A resumed Widevine DASH download saved ciphertext.** The resume pass skips every
  staged index, including segment 0, and segment 0 is where the init box is parsed —
  so no track was known to be encrypted and each later segment was staged as it
  arrived. The licence had already been paid for. The staged init segment is now read
  back (`DownloadStorage.getChunk`) before the loop.
- **Pausing a download that had not started did nothing.** Only the stored record was
  flipped; the queued task kept its status, so `processQueue` started it a moment
  later and wrote `downloading` over the pause. The queued copy is flipped too, a
  paused task is put back rather than discarded, and the queue pass is bounded so an
  all-paused queue cannot spin.
- **Absolute paths needed a permission.** Chrome only fills
  `DownloadItem.absolutePath` when `downloads.ui` is granted; with `downloads` alone
  the native host was handed `clip.ts` relative to the Downloads folder, so remux,
  mux and GIF conversion failed with an input ffmpeg could not find. The tests always
  stubbed `absolutePath`, which is why they never noticed.
- **Pause/Resume acted on finished rows.** Both bulk actions walked
  `getActiveDownloads`, which deliberately carries the recent finished rows, so
  pausing flipped completed records to `paused` and the next Resume re-queued a file
  already on disk. The click also used a different predicate from its own label, so a
  mixed list showed "Pause" and resumed.
- **The native host wrote into a dead pipe forever.** Once the browser's end is gone
  every progress write raises EPIPE; the host logged it and kept going, which is how
  `host-stderr.log` reached 5426 lines of which 5414 were EPIPE. The pipe is now
  treated as terminal (writes suppressed, the child still finishes the file) and the
  log is trimmed to its tail when the host starts.
- **A licence with no content key is a failure.** `widevine.py` exits 0 for a licence
  carrying only key-control keys; the host said `success: true` with an empty key set
  and the engine reported "no content keys were obtained (null)". It now names the
  key types it got.
- Queue dedup, resume bookkeeping and small hardening: re-queueing an id replaces its
  queued copy; a cancelled-while-paused download no longer leaves its staged chunks in
  IndexedDB; `totalSize` on a resumed DASH/segments pass counts what was already
  staged instead of starting from zero; `segmentNumber` tolerates a `/` in the query
  string (a signed `?Signature=a/b` made every segment sort equal, and the merge fell
  back to a compare that puts `seg-10` before `seg-2`); `removeDownload` forgets the
  record's whole key set, not just `record.url`; a dead native port is reported as
  "yt-dlp could not be started" with the row and its dedup keys wound back instead of
  leaving a `downloading` row with no process; `sanitizeFilename` drops a trailing dot
  or space, escapes a Windows device name (`CON`, `NUL`, `LPT1`), and no longer cuts
  an emoji in half; the linked-page crawl labels each page with its own site; and the
  `content.js` repair now injects into every frame, matching `all_frames: true`, so a
  player inside an iframe is no longer left with a dead context — it falls back to the
  top frame if a single frame refuses the injection.
- **A shared directory name no longer becomes the filename.** Twinkaboo serves its
  category icons from `.../cthumbnails/<name>.png`; `deriveVideoId` accepted the
  directory as the asset id, so a whole batch landed as
  `Title [cthumbnails].png` and the browser resolved the clash with `(1)`..`(n)`.
  Where the id equals the file's own parent directory, the name now carries the
  file stem plus the URL hash (`[blue-b9b9756]`); a one- or two-character stem
  still falls back to the hash alone. Numeric and page ids are unchanged.
- `buildDownloadFilename` reads the URL's last two path parts once, through
  `pathParts`, instead of leaving naming with no idea which segment was a folder.
- **The linked-page crawl no longer depends on the native host.** With the host
  disconnected it returned nothing for every page and the popup blamed the page
  ("No videos found here") while 29 detections sat in the list. Each crawled page
  is now scraped in-extension first (cookies included); the native pass still runs
  when the host is up and stops for the rest of the crawl after a host-level
  failure. Pages that yielded nothing are no longer returned as empty records.
- Tapping a result that produces nothing now says why: which other media was on
  the page, that an embedded player needs the local tools, or that yt-dlp could
  not be started. A Video pick with the host down used to be a silent no-op.
- **The Widevine licence URL is discovered, not just configured.** Precedence is
  the stream's own `<widevine:Laurl>` from the manifest, then the licence POST the
  player itself made in the last ten minutes (captured from `webRequest`, keyed by
  the page origin), then the Options setting. Most endpoints are token-gated and
  a token expires, which is why the capture has a TTL and the setting still wins
  after it.
- Licence POSTs now carry the page's `Origin`/`Referer` and the site cookies.
  They run from the native host, which has no browser session, so a token-gated
  endpoint was answering 401/403 to an otherwise valid challenge.
- `--header` in `widevine.py` splits on `": "`, not `"="`.
- **The Gecko build reports its missing native host instead of failing.** Every
  native call went to `connectNative` and came back as "Attempt to postMessage on
  disconnected port", which reads as a broken install. `nativeRequest` now refuses
  up front with the reason (`nativeRequest` guard), `nativeStatus` answers
  `{torBuild: true}` without connecting, and the popup says "Tor build: yt-dlp and
  ffmpeg are disabled by design". Detection uses the Gecko manifest, so it holds
  even before `tor-build.json` has loaded.
- **The wake is patient, and clicks even when a preview plays.** Script-rendered
  players mount after load and often show only a card preview until the real
  player is clicked, so a single look found nothing useful and an 8-second
  preview got queued. It now retries for ~3s for an element or a play control and
  clicks whichever control it finds, not only when no element exists.
- **Card detection waits for the right thing.** It returned on the first
  non-empty sniff, which is the card's preview inside the first second — so the
  manifest arriving a moment later was never seen and the preview was queued.
  Detection now holds out for a manifest or a non-preview video and keeps what it
  saw as the fallback when the window expires.
- **Media inside escaped framework props is read.** `sources="[{&quot;src&quot;:&quot;…mp4&quot;}]"`
  is how a Vue/Nuxt grid carries its cards; the entity-escaped text made every
  URL regex miss. The HTML is unescaped first and a JSON `"src":"…"` form is
  matched alongside the attribute forms.
- **A listing page always crawls its cards** (bulk scope), toggle or not — a
  category grid has no playable item of its own, so without it the pass returned
  the single card that happened to be previewing.
- **The poster/preview rule is per page, not per batch.** Judging all tabs as one
  set meant a single ordinary video on any tab deleted every other tab's
  previews — on a site whose clips are all called `preview` that left exactly one
  video for the whole pass. Each page (or each resolved RedGifs card) now decides
  for itself. Queued items are copies, so a shared candidate no longer keeps a
  page stamp from an earlier run.
- **The same video arriving once per tab collapses to one record.** `expires` on
  its own was treated as a signature, which exempted `?md5=…&expires=…` URLs from
  normalisation — so every tab minted a different canonical key and one video
  landed as N files. Only a real signature (`Policy`/`Signature`/`Key-Pair-Id`,
  `X-Amz-*`, `X-Goog-Signature`) now exempts a URL; `md5`, `st`, `hdnts`,
  `keypairid` are added to the volatile set.
- **A bulk pass starts the players.** A player that never ran has fetched
  nothing, so there is nothing to sniff — the reason a mass download used to
  bring back fragments (or nothing). `wakeForSniff` mutes and plays up to three
  elements per tab, or clicks a play control when there is no element, and the
  all-pages pass does that for every http(s) tab (capped at 20) before reading
  the list, with a 2.5 s settle. Muted playback needs no user gesture, and the
  content script does the work — the popup fans out, bubbles aside.
- **A listing page no longer gets a yt-dlp job.** Category, search and short
  `/videos/<token>` paths (faphouse's `/videos/vr`) hold no video of their own, so
  the generic extractor answered "Unsupported URL" and the row failed. Those
  paths skip the yt-dlp attempt and go to the page picker.
- **Retry inherits a page when its record has none** (the active tab), so a row
  queued before page stamping stops 403-ing on repeat.
- `isVideoPageUrl` recognises eporner's `/login/<base64>` link as media, and a
  related link that decodes to a file is **queued directly instead of going to
  yt-dlp** — no extractor round trip, so no second helping of 429.
- **Every queued item carries the page it came from.** Sniffer items have no
  `pageUrl`, and without one no `Referer` is sent — erome's CDN answers 403 to
  that and 206 with it (measured: `403` bare, `206` with
  `Referer: https://www.erome.com/a/<id>`). The tab being acted on is used when
  the item has none.
- **cbcs: a second protected run in one sample decrypted with the wrong IV.** The
  chain was taken from `out` (plaintext) instead of the previous ciphertext
  block; AES-CBC needs the ciphertext. A test that encrypts two runs with the
  correct chain now passes; the path had none before.
- **A Range request answered 200 is now an error**, not a silent N-times merge:
  a server that ignores ranges would otherwise have every chunk append the whole
  file.
- `scrapeMultiplePages` writes its `seenUrls` back and filters each page against
  it, so a later page no longer re-returns what an earlier one already found
  (`seenUrls` had never been populated).
- `extractEmbeddedJsonText` only applies its src-name filter to scripts that
  *have* a src; inline JSON was being skipped wholesale by it.
- A `driveScroll` message that has to create a detector now `init()`s it, instead
  of leaving an observer-less object behind for later mutation batches.
- `currentTorSocks()` is single-flight (a burst of messages no longer runs the
  same SOCKS probe N times) and `nativeRequest` starts its timeout only after the
  message reaches the port, so a slow probe no longer reads as a slow host.
- `scripts/register-native-host.ps1` is a read-modify-write that keeps existing
  origins and `allowed_extensions`, and writes BOM-less UTF-8. `-Name '(Default)'`
  was correct — verified with `GetValueNames()`, which returns one empty name.
- The manifest's `path` is an absolute launcher path Chrome resolves when it spawns the host,
  so it has to be valid on the machine doing the spawning, and the script derives it from its
  own location. A drive letter mapped with `net use` is per-session, so a manifest written
  where the letter existed can point at a letter that is simply absent elsewhere — Chrome
  then answers "Specified program is not registered" while the registry key, the manifest and
  the `.bat` all look correct. Run the script from the copy of this folder the machine can
  actually see, and re-run it after the mapping changes; a UNC path survives that boundary
  where a mapped letter does not. One shared manifest cannot carry two machine-specific
  paths, so a second machine points its registry value at its own manifest copy.
- **Eporner's `/login/<base64>` download links are unpacked** to the file path
  they wrap, for the engine and for yt-dlp alike — yt-dlp answered them with
  "Unsupported URL" and the engine had no extension to classify or name them by.
- Multi-video yt-dlp runs are paced (`--sleep-requests 1 --sleep-interval 1`);
  a burst of ten pages is what returns 429.
- **RedGifs downloads the clip, not the poster.** The cards are `-poster.jpg`
  art and the clip sits behind an id (`data-gif-id`, `/watch/<id>`), so following
  the DOM produced stills. The popup now collects the ids and resolves each
  through `api.redgifs.com/v2/gifs/<id>` (`hd` → `sd` → `silent`) before anything
  else, for the page's own gif and for a whole listing.
- **Empty responses are a failure, not a file.** A chunk that answers 200 with no
  body used to merge into a 0-byte download; the engine now throws on it, and a
  yt-dlp job that exits 0 having written nothing is reported as failed
  (`nonEmptyFiles`) instead of being handed to the browser.
- **A tab open across a reload is repaired, not abandoned.** With no content
  script every `tabs.sendMessage` to that tab fails, which is why a bulk pass
  stopped scrolling and its DOM half vanished. The popup now asks the background
  to inject `content.js` (`scripting` permission) and retries once; `content.js`
  is written to survive a second injection so no observer or listener doubles.
- **Auto no longer ships a page's own thumbnails and card previews.** Once a
  non-preview video is on the list, stills are dropped (they are the thumbnails
  of that clip) and `preview_240p`-style clips go too — the case where a batch
  arrived as "5-second clips and pictures". A page with no real video still
  yields its stills, and the Images / Video chips keep their explicit meaning.
- yt-dlp is told `--extractor-args generic:impersonate`, so Cloudflare's TLS
  challenge no longer answers 403 to the generic extractor. That needs
  `curl_cffi` in the host's Python — **and a version yt-dlp accepts**: 0.15.x
  here, because yt-dlp 2026.07.04 rejects 0.17 with "Only curl_cffi versions
  0.5.10 and 0.10.x through 0.15.x are supported". Without the package the flag
  only warns; nothing else breaks.
- Manifest permissions trimmed to what the code uses: `activeTab` (redundant
  next to `<all_urls>`) and `declarativeNetRequestWithHostAccess` (the DNR rules
  only ever `block`, and block rules need no host-permission variant). The
  Gecko delta list loses the corresponding line. `identity` stays because Drive
  backup is a real feature — remove it, `oauth2` and the Drive setting together
  if you never use it.
- The licence capture is split across two listeners on purpose: `requestBody` is
  not an allowed `extraInfoSpec` for `onBeforeSendHeaders` (registering it there
  fails with status 15 and takes the whole worker down). The body parks a
  candidate on `onBeforeRequest`; the headers confirm it on
  `onBeforeSendHeaders`, joined by request id.
  `tests/webrequest-specs.test.js` now pins the allowed `extraInfoSpec` values
  per event, because this class of mistake kills the service worker rather than
  one feature.
  `scripts/worker-load-probe.js` loads the worker top level against a chrome stub
  that enforces the same rules, so the throw is reproduced without a browser.
- The popup says "Extension worker not responding - reload on chrome://extensions"
  when its first message is rejected, because a dead worker otherwise makes every
  button look broken with no explanation.
- Licence POSTs carry a browser `User-Agent` and `Accept-Language` by default
  (some endpoints sniff both and refuse `Python-urllib`), and a 404 on a bare
  licence URL retries once with the `/widevine` suffix these servers normally
  end in — the VideoHelp thread is exactly two people supplying each other that
  suffix.
- **A header value is no longer cut at its first `=`.** Every value containing a
  URL (`Referer: https://…`) used to become a header named `Referer: https`.
- **Native-host manifest allows both extension ids.** The same folder is installed
  twice in the profile (`gofecpm…`, key-derived, and `eomhgl…`, path-derived), and
  `allowed_origins` named only the first — so a popup running under the other id
  got "Native host disconnected" for every call. Re-running
  `scripts\register-native-host.ps1` writes a single origin back, so keep both.

### Version 2.2.1
- The popup is one primary **Download** button with a three-way scope switch
  (**Item / This page / All pages**) and type chips, replacing the button-per-type
  grid whose top row never did anything useful. The button picks the method; the
  scope and type narrow it.
- The six secondary tools folded in: detected-media-in-this-tab and
  detected-media-in-every-tab are the scope now, and **Include media from linked
  pages** runs the one-level crawl (plus the yt-dlp related-link pass for video) as
  part of the bulk download instead of a separate button. **Save page text** stays.
  The toggle is remembered.
- **Clear finished moved next to the rows it clears** (Downloads header). A
  record that fails to delete no longer aborts the sweep: both the extension
  records and the browser Download-history erase are guarded per entry, the toast
  reports how many were cleared, and the list re-reads either way.
- Failed and cancelled rows carry **Retry**, which re-queues the stored URL past
  the dedup index (`force`) and drops the dead row.
- The detection line under the button states what was found, so the count is
  visible before a click. Section headings are uppercase, the header is a real
  brand row, and `no-downloads`/empty-state copy follows the dark and light themes.

### Version 2.2.0
- **Widevine L3 decryption.** A DASH stream that declares Widevine is no longer
  reported as unplayable: with an L3 device blob and a licence URL configured,
  the extension runs the licence challenge through the native host
  (`native-host/widevine.py`), then decrypts the CENC samples itself (`cenc.js`).
  Handles `cenc`/`cens` (AES-CTR) with subsample maps; the counter advances
  by byte position within a sample, which is what keeps non-block-aligned clear
  prefixes (18 bytes on the Bitmovin stream) from corrupting the rest. `cbcs` decrypts via the
  same code path but is not exercised against a real stream — best-effort.
- The licence protocol is hand-encoded against `license_protocol.proto` field
  numbers, so there is no protobuf runtime dependency. Verified byte-for-byte
  against pywidevine for challenge construction, context derivation, key
  derivation and licence parsing.
- **`Referer`/`Origin` are now sent on every media fetch.** They were absent
  entirely, which is the usual cause of a media URL that works in the player
  returning 403 or an HTML page to a background request. Set from the page URL
  on chunk, segment, key and magic-byte probes. The **Send Referer / Origin**
  setting turns both off for Tor users, at the cost of those 403s.
- **The content-hash index moved out of `chrome.storage.local`** into the
  download database, keyed per hash and evicting the oldest rows past 20 000.
  It was one storage key rewritten in full per save, with no pruning: 6 061
  entries on a working profile against a 10 MB quota, and a failed write there
  lost the entry — which is what lets the same bytes download again. The old key
  is imported once at startup and then removed.
- `unlimitedStorage` is now requested, because `storage.local` still holds the
  settings and the recent-download index.
- **The native host validates what it is handed.** Only `http(s)` URLs are
  accepted (a bare argument starting with `-` was read by yt-dlp as an option),
  `outputDir` must be absolute, and a naming template that resolves outside the
  output directory falls back to the default instead of writing elsewhere.
- **`dist/` is tracked and stamped.** `dist/BUILD_INFO.json` carries a digest of
  every build input and a test fails when the two disagree, so a stale package
  cannot be committed. `npm run build` now inlines CENC, builds the Gecko
  package, then runs `check` against the result; `npm run check` is lint + test
  alone. `.github/workflows/ci.yml` runs the same sequence.
- `cenc.js` and `lib/media-naming.js` are inlined into `background.js` by
  `npm run inline-cenc`, because Chrome loads that file as a module and Gecko as
  a classic script — an `import` cannot satisfy both. Edit the module, run the
  build; the inliner refuses to run if a module's guard symbol has disappeared.
- Naming, container typing and page-URL classification moved out of
  `background.js` into `lib/media-naming.js` (28 assertions load it with a plain
  `require`, no VM sandbox). `background.js` is still the service worker and
  still large — popup, HLS/DASH parsing and the sniffing pipeline remain in it.
- New Options fields: **Widevine Device Blob**, **Widevine Licence URL** and
  **Send Referer / Origin**.

### Version 2.1.21
- Gallery items no longer collapse onto one filename. A page that hands every asset
  the same title (and no per-item id) produced `Title.webp`, `Title (1).webp` …
  `Title (100).webp`; each asset now carries its own `[asset-id]` suffix, so the
  name is unique before the browser ever has to resolve a collision
- WebP/JPEG/PNG/GIF/AVIF content types now map to their real extensions. Without
  a mapping, `ensureMediaExtension` had nothing to correct the name with and the
  caller appended `.mp4`, which is how WebP bytes ended up as
  `downloaded_media (2).mp4` and `…RedGIFs (7).mp4`
- A media extension on the name is now checked against the served content type
  instead of being trusted, so a container that disagrees with the URL is relabelled
- The content-hash index is written through a single serialised chain. It is one
  storage key holding one object, so concurrent downloads finishing in the same
  tick clobbered each other's read-modify-write and dropped entries — measured
  1 of 5 surviving. An unrecorded hash is what let byte-identical files be saved
  again as `(1)`..`(N)`
- RedGifs: the player's JSON metadata endpoint (`api.redgifs.com/v2/gifs/<slug>`)
  is no longer queued as if it were the clip. It is resolved to the real file
  first, which removes the `Server sent a non-media body for a video URL` failure
  on every RedGifs page
- `scripts/dedupe_media.py`: content-addressed cleanup for the folder this
  produced (see below)

### Version 2.1.20
- GIF downloads now convert animated WebP and APNG/PNG input into actual animated
  `.gif` files through the native host's Pillow converter; they no longer merely
  classify those source formats as GIFs
- Conversion never overwrites an existing output. The source is removed only after
  a valid GIF is produced; failed conversion preserves the original and removes
  partial output

### Version 2.1.19
- Static WebP icons and language flags under Next.js/static media directories are
  excluded from GIF batches; they are site chrome, not animated feed items

### Version 2.1.18
- GIF listings that serve animated WebP items (including Sex.com) now include those
  items under GIFs instead of rejecting them for not ending in .gif
- All-tabs downloads carry each source tab's URL so GIF-listing classification works
  there too

### Version 2.1.17
- Video-manifest cleanup no longer discards images and GIFs found on the same page
- Image identity includes the normalized asset URL, so different GIF/WebP/PNG/JPG URLs
  remain distinct even when they share a numeric filename
- GIF/Image 'This tab' and 'Every tab' queue the full unique batch instead of stopping
  after 40 items; Single still selects one item

### Version 2.1.16
- Browser-saved media is hashed with SHA-256 before Chrome creates a file. Identical
  content is marked skipped instead of being saved again with a numbered filename;
  simultaneous duplicates and inline data payloads use the same persistent index
- Existing files are not removed or renamed. Native yt-dlp downloads use a separate
  save path and are not covered by this content index

### Version 2.1.15
- Clear all finished also erases this extension's completed/interrupted entries from
  Chrome Download history. Other apps and in-progress downloads are excluded, and
  files on disk remain untouched

### Version 2.1.14
- Ordinary pages no longer invoke the feed scroll driver. Automatic feed scrolling is
  media-gated and controlled by the separate, off-by-default 'Auto-scroll feeds for new
  media' setting in the popup

### Version 2.1.13
- Clear all finished no longer opens a modal confirmation that can dismiss Chrome's
  popup before the clear runs; one click clears the notices and keeps saved files

### Version 2.1.12
- Video → Single falls back to the first linked video page when yt-dlp rejects a
  category/listing URL as unsupported; the existing related-page extractor is capped
  at one item for this path

### Version 2.1.11
- Feed downloads use their nearest item/card label instead of the listing page title
- Later distinct assets sharing a label get a short asset-id suffix instead of the
  browser's `(1)`/`(2)` suffixes; labelled inline items use descriptive names too

### Version 2.1.10
- Clear all finished sweeps the full history rather than the popup's eight recent rows;
  saved files stay untouched
- More download tools use explicit page/tab/link scopes, and the two detected-media
  buttons now have working queue handlers
- Infinite feeds scan nested insertions and changed media sources, restart lazy-scroll
  driving on later mutation batches, and route inline data images/video/audio through
  the auto-download setting on any site, including cross-origin feed frames such as
  perchance.org/evolens

### Version 2.1.9
- Chrome is no longer misclassified as Tor when it exposes a `browser` namespace
- Google Drive Connect uses Chrome's identity token API with the extension's own OAuth client
- Successful authentication immediately shows the connected state, repeat clicks cannot open
  duplicate auth requests, and failures display the actual error

### Version 2.1.8
- Infinite-scrolling feeds now keep auto-downloading: each detection batch claims
  its best not-yet-queued clip instead of re-picking the one winner that is already
  on the queue, so a RedGifs home feed yields every clip watched into view (up to
  the 25-per-tab cap), not just the single largest one seen so far

### Version 2.1.7
- RedGifs clips are named their real description, not the niche page. The API has no
  title field, so the tag list is used — the same string yt-dlp builds, keeping both
  download paths consistent. Guest token is cached for 20h; lookups are per slug

### Version 2.1.6
- HLS `#EXT-X-BYTERANGE` is honoured, including on `#EXT-X-MAP`. Playlists that address
  one `.m4s` file by byte range (RedGifs and most fMP4 packagers) no longer re-download
  the whole file per segment: a 31s clip went from 262 MB to 15 MB
- Site brands are stripped from titles with `|`, `—` and `·` separators too, not just `-`
- Long lowercase ids (RedGifs' `?gif=` / path slug) are used for identity

### Version 2.1.5
- yt-dlp jobs name files by title too (`%(title)s.%(ext)s`), matching the browser path.
  `--force-overwrites` replaces `--no-overwrites`: yt-dlp skips an existing name rather
  than replacing it, so a different video sharing a title would simply not download.
  Two videos with the same title now replace each other rather than one vanishing
- `{id}` remains available in the template when a guaranteed-unique name matters

### Version 2.1.4
- Files are named their title (`Beach set.jpg`), not `Title [id].jpg`. The id stays
  available through the `{id}` template token
- Images are named their own `alt`/`title` text when the page gives one; the page title
  is the fallback, and same-named files are uniquified by the browser as `(1)`, `(2)`
- Generic titles ("video") still fall back to the asset id so five assets do not all
  become "video.jpg"

### Version 2.1.3
- A page URL carrying an `id` parameter no longer names every asset on it the same:
  the shared id is paired with each asset's own hash, so names stay grouped and unique
  (and each asset keeps its own dedup identity instead of being swallowed by the first)

### Version 2.1.2
- Popup gets a real `h1` and a `main` landmark; heading order and the library search
  are now announced correctly
- Long unbroken filenames no longer push a download row wider than the popup, so
  200% zoom reflows instead of scrolling sideways

### Version 2.1.1
- AES-128 HLS now decrypts instead of saving ciphertext marked complete (the key was
  imported with only the `decrypt` usage, so the unpadding fallback always threw)
- Separate audio renditions are now muxed into the video file by the native host

### Version 2.1.0
- Popup rebuilt as a type x scope grid: video, images, GIFs and audio, each for the
  single best item, this tab, or every tab
- Images and GIFs are collected from the page DOM as well as the network sniffer, so
  assets near the top of a document are no longer missed
- Audio (MP3/FLAC/ADTS) and GIF payloads pass the magic-byte gate that used to refuse them
- Relative media URLs from the page scan are resolved before queueing instead of failing
- Pause and Clear disable themselves when there is nothing to act on; Clear asks first
- Tools missing from PATH are now found; yt-dlp gets a JS runtime and the EJS solver
- Downloads resolve to H.264/AAC MP4 with a JPEG cover instead of VP9/WebM + MKV
