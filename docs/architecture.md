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
