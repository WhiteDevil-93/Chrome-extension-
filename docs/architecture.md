# Ablierated Media Downloader — Architecture

## Flow Diagram

```mermaid
flowchart TD
    A[User visits page] --> B[content.js injects]
    B --> C[Sniffs media: video/audio tags, HLS/DASH]
    C --> D[Reports to background.js]
    
    E[User opens popup/sidepanel] --> F[popup.js/sidepanel.js]
    F --> G[Asks background.js for detected media]
    G --> D
    
    H[User clicks download] --> I[background.js DownloadEngine]
    I --> J{Media type?}
    
    J -->|Direct URL| K[Lane 1: Browser download]
    J -->|HLS/DASH| L[Lane 2: Chunked download]
    J -->|DRM/Complex| M[Lane 3: yt-dlp via native host]
    J -->|Widevine| N[Lane 4: widepipe acquire]
    
    K --> O[downloads API]
    L --> O
    M --> P[native-host/host.js]
    N --> P
    
    P --> Q[ffmpeg/yt-dlp]
    Q --> R[Output file]
    
    I --> S[Hub client]
    S --> T[hub/hub/app.py FastAPI]
    T --> U[DB + disk management]
    
    N --> V[widepipe/widepipe/acquire.py]
    V --> W[CdmProvider + LicenceClient plugins]
    W --> X[License exchange]
    X --> Y[Decryption]
    Y --> R
```

## Large-file native merge

The native host accepts bounded 1 MiB chunk frames, writes them with backpressure,
and computes SHA-256 as bytes arrive. The worker verifies content-dedup receipts
before committing the output and discards duplicate or failed merges. Browser and
offscreen merging remain available when no native library target is configured.
The real host-process suite verifies multi-chunk byte integrity and digest parity.

## Hub item states

The hub's store answers one question per row: what became of this URL. Four
answers are terminal (`hub/db.py:TERMINAL_STATUSES`) and two of them are
routinely confused for each other:

- **failed** — the run did not produce the file, and re-presenting the *same*
  URL is a reasonable next move (`hub-offline`, `engine-failed`, `auth-wall`).
- **expired** — the origin answered that *this URL* is gone (`http-410` from
  the server-safe lane, `signing-expired` from the segment lane). Re-presenting
  it can only expire again; the move is back to the page for a fresh mint.
  Both rows are re-armable by `jobs.retry_item`, and both drop the `.part` and
  its ack record, so a later attempt never Ranges from a phantom offset.
- **cancelled** — an operator stopped it. Nothing to infer.
- **complete** — bytes landed and `sha256` was computed over the final file.

Two honesty rules hold those meanings:

1. **A dead link does not demote a lane.** The per-host ledger
   (`lane_outcomes`, learned by `lane_memory`) still records the stamp —
   `unavailable` — but with `counts_fail=False`, because three expired links on
   a host must not close the lane that was only first to notice (the demotion
   rule is three fails).
2. **A completed row wears no scar.** `complete_item` clears
   `errorClass`/`errorCode`, so a row that succeeded on its second attempt does
   not still display the first attempt's error.

Before 2026-12-14 nothing produced `expired` at all: 152 of 185 failed rows in
the live db were `http-410` filed as `hub-offline` ("could not reach the
origin"), and 8 more were `manifest http-410` filed as `engine-failed` on a
config where the engine was switched off.

## Key Files

| Component | File | Purpose |
|-----------|------|---------|
| Extension entry | manifest.json | MV3 manifest, permissions, service worker |
| Service worker | background.js | Main download engine, media detection, queue |
| Content script | content.js | Injects into pages, sniffs media elements |
| Host normalization | lib/host-normalizer.js | Shared JS host matcher; Python parity uses the same fixture corpus |
| Popup UI | popup.js, popup.html | Quick download actions |
| Side panel | sidepanel.js, sidepanel.html | Persistent download queue view |
| Options | options.js, options.html | Settings |
| Native host | native-host/host.js | Bridges extension to yt-dlp/ffmpeg |
| Hub | hub/hub/app.py | Local FastAPI server for coordination |
| Widepipe | widepipe/widepipe/acquire.py | DRM acquisition pipeline |

## Download Lanes

1. **Lane 1 (Browser)**: Simple URLs → `chrome.downloads` API
2. **Lane 2 (Chunked)**: HLS/DASH → download segments, concatenate
3. **Lane 3 (yt-dlp)**: Complex sites → `yt-dlp` via native messaging
4. **Lane 4 (Widepipe)**: DRM content → widepipe pipeline with license exchange
