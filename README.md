# Ablierated Media Downloader

A powerful browser extension for downloading media content with intelligent stream detection, ad blocking, and advanced download management.

**Build status (verified 2026-11-12):** every npm workflow passes at version `2.1.21` — `npm run lint` (ESLint over the shipped sources, config in `.eslintrc.json`), `npm run test` (Jest, 8 suites / 145 assertions that load the real `background.js` and page scripts through `node:vm` — no mock copies), `npm run build` chaining both, and `npm run build:firefox` regenerating `dist/firefox/` plus the installable `.xpi`/`.zip`. There is no CI setup (`.github/` is empty; "workflows" here means these npm scripts). Caveats: `npm run watch` uses a polling runner (`scripts/watch-tests.mjs`) because OS-level file watchers — and therefore `jest --watch` — fail on SMB/UNC network mounts like the one this checkout sits on; plain `jest --watch` is fine on a locally mounted clone (which also needs at least one git commit for its file scan). The Gecko/Tor manifest and package contents are verified by test, but no real Firefox/Tor instance has loaded this build in this environment.

## Features

### 📥 Advanced Download Capabilities
- **Chunked Downloads**: Breaks large files into manageable chunks for faster and more reliable downloads
- **Concurrent Downloads**: Support for multiple simultaneous downloads up to configurable limits
- **Automatic Resuming**: Continues downloads from where they left off after interruptions: queued and in-flight tasks are recovered from IndexedDB after a service-worker restart, and chunk fetching resumes from stored chunks
- **Queue Processing**: Downloads are pulled from a FIFO queue up to the concurrent-download limit; every task carries the same priority (nothing assigns a different one)
- **Download Progress**: Real-time progress tracking with detailed status updates

### 📺 Smart Media Detection
- **Multiple Stream Types**: Supports HLS (.m3u8), DASH (.mpd), and standard video/audio formats
- **Dynamic Detection**: Automatically detects and monitors media elements as they appear on the page
- **Watched Elements**: `<video>`, `<audio>`, and `<source>` tags, plus `data-hls-player` / `data-dash-player` attributes
- **Stream Analysis**: Identifies streaming protocols and format types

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

### From Source

1. Clone this repository or download the extension files
2. Navigate to the extension directory:
   ```
   L:\ablierated-media-downloader
   ```

**Host Python (native messaging: yt-dlp + `bypass.py` + GIF conversion):** `C:/Python314/` — the bypass imports `bs4`, so it needs `requests` + `beautifulsoup4` installed; `pysocks` additionally lets the Tor SOCKS proxy the host injects take effect for Python fetches, and `curl_cffi` enables Chrome TLS impersonation (without it Cloudflare-watched fetches fall back to plain requests, 403'd). GIF conversion uses `Pillow` (`PIL`). On this machine all five are installed; `C:/Users/USERPC/miniconda3/` has requests but no bs4.

3. Load the extension into your browser:

   **Chrome/Edge:**
   - Open chrome://extensions/
   - Enable "Developer mode"
   - Click "Load unpacked"
   - Select the extension directory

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
dist/ablierated-media-downloader-tor.zip installable
dist/ablierated-media-downloader-tor.xpi installable (same bytes, .xpi extension)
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
(`torSocks`, default `socks5h://127.0.0.1:9150`), and the host:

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

Cloud uploads to Google Drive and OneDrive. Sending a Drive or OneDrive token through Tor
is a bad idea regardless of whether the request would succeed, so the `identity` permission
is dropped and those handlers return "Cloud uploads are disabled in the Tor build".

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
- User interface for download management
- Real-time progress and status updates
- Quick action buttons
- Settings management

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
- `getQueueStatus`: Read queue counters (the background does not push queue state)
- `getDetectedMedia`: Get media detected for the current tabs

#### Between Background and Content Scripts
- `mediaDetected` (content → background): Notification of detected media
- `collectImages` (background → content): DOM image collection for the popup grid
- `startDetection` / `stopDetection` (background → content): Resume or suspend detection
- `downloadMedia`: handled inside content.js; nothing currently sends it

#### Messages to Components
- `downloadProgress`: Progress updates
- `downloadComplete`: Download completion notification
- `downloadFailed`: Download failure notification

## Configuration

### Default Settings

```javascript
{
  "autoDownloadEnabled": true,
  "autoMergeChunks": true,
  "adBlockingEnabled": false,
  "trackersEnabled": false,
  "memoryOptimization": true,
  "saveToGoogleDrive": false,
  "saveToOneDrive": false,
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
- `activeTab`: Temporary access to the active tab for the toolbar action
- `storage`: Local storage for settings (chrome.storage.local)
- `cookies`: Reads page cookies to build auth headers for media fetches
- `alarms`: Schedules the periodic storage/quota check
- `webRequest`: Sniffs media responses for the detection pipeline
- `nativeMessaging`: Talks to the local yt-dlp/ffmpeg host
- `declarativeNetRequest`: Ad/tracker blocking rules
- `declarativeNetRequestWithHostAccess`: Lets DNR act on hosts the extension can access
- `identity`: Google Drive / OneDrive cloud saves (dropped in the Gecko build)
- `<all_urls>`: Cross-site media detection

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

**Still no live key fetch.** Two community devices were tested end to end
(`medvm/widevine_keys` android_generic, `TDenisM/widevinedump` sony L1). Both
parse, both produce challenges that the server *accepts structurally*, and both
are refused with `ACCESS_DENIED` — as is pywidevine's own challenge with the same
devices, which classifies the refusal as device revocation, not this code. Both
source repos are stale (last pushed 2023-01 and 2021-12), so the devices are
likely revoked. A current `.wvd` is required.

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
  on chunk, segment, key and magic-byte probes.
- `cenc.js` is inlined into `background.js` by `npm run inline-cenc`, because
  Chrome loads that file as a module and Gecko as a classic script — an `import`
  cannot satisfy both.
- New Options fields: **Widevine Device Blob** and **Widevine Licence URL**.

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
