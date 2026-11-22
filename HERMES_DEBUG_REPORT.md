# Hermes Debug Report — ablierated-media-downloader

Date: 2026-11-21
Repo: A:\ablierated-media-downloader (Chrome/Firefox MV3 extension + native messaging host)

## What was broken

1. **Stale `.xpi` artifact violating the build-consistency contract (the only failing test).**
   `tests/build-consistency.test.js` requires `dist/` to contain exactly one installable —
   `dist/ablierated-media-downloader-tor.zip` — with no `.xpi` alongside. A leftover
   `ablierated-media-downloader-tor.xpi` from a pre-rename build sat in `dist/`, so the
   initial `npm run test` run failed with 1 failure (build-consistency).

## What was changed

1. **`tor/build.mjs`** — the build now deletes the stale `.xpi` (and the previous `.zip`)
   before rebuilding, so every fresh build satisfies the consistency contract regardless of
   what a previous build left behind:

   ```js
   // A .xpi left over from the pre-rename build breaks the consistency contract too,
   // so drop it here rather than trusting every checkout to have cleaned it up by hand.
   const xpiPath = path.join(root, 'dist', 'ablierated-media-downloader-tor.xpi');
   await removeIfLocked(xpiPath);
   ```

   `removeIfLocked` (already used for the `.zip`) handles Windows open-handle errors if a
   browser or scanner is holding the file open.

No other code changes were needed. No user data deleted; no git commits made.

## Verification — exact commands and results

| # | Command | Result |
|---|---------|--------|
| 1 | `npm install` | exit 0 — "up to date, audited 341 packages", 0 vulnerabilities |
| 2 | `npm run lint` | exit 0 — eslint clean (background.js, content.js, popup.js, options.js, cenc.js, lib/*.js, native-host/host.js, tor/*.mjs, tests/*.js) |
| 3 | `npm run build` | exit 0 — runs full jest suite then packages: **Test Suites: 16 passed, 16 total; Tests: 462 passed, 462 total** |
| 4 | `ls -la dist/` | only `ablierated-media-downloader-tor.zip` (154,912 bytes) + `BUILD_INFO.json` + `firefox/` staging — contract satisfied |

### Real run of the app (executable components)

The extension has no headless CLI entry point; its executable components are the
MV3 background worker and the native messaging host. Both were exercised for real:

1. **Background worker load probe** — `node scripts/worker-load-probe.js`:
   - Output: `TOP LEVEL OK` (exit 0). `background.js` top level loads clean under the
     probe's Chrome-extension environment shim.

2. **Native messaging host — real end-to-end download** — spawned `node native-host/host.js`
   exactly as Chrome would, speaking the length-prefixed JSON frame protocol over
   stdin/stdout, then drove it with real commands:
   - `ping` → OK (`torSocksReachable: false` — Tor daemon not running on this host;
     expected environment state, not a code error)
   - `download` (jobId `real-run-1`, URL `https://download.samplelib.com/mp4/sample-10s.mp4`) →
     real yt-dlp job ran: state `started` → `downloading` with percent events
     0/1/2/4/9/19/38/76/100 → final `job` message
     `{"state":"done","success":true,"code":0,"files":["...\\abl-real-run-1795223036904\\samplelib.mp4"]}`
   - `moveFile` (downloaded file → `...\\Media\\Video\\samplelib.mp4`) →
     `{"success":true}` — the post-download relocation path works
   - `statFile` on the final path → `{"exists":true,"size":5486105}` — 5.3 MB mp4 verified on disk
   - Host startup log confirms tool resolution: `ffmpeg=C:\Program Files\DownloadHelper CoApp\ffmpeg.exe`,
     `ytdlp=C:\Python314\Scripts\yt-dlp.exe`, `python=C:\Python314\python.exe` — all present
     (verified: `yt-dlp --version` runs)

3. **Post-fix re-run (self-heal loop)** — after the `tor/build.mjs` fix,
   `npm run build` (lint gate + 16 suites/462 tests + packaging) exited 0, and a final
   `npm run lint && npm run build` re-run was green with no regressions.

## Summary

- **Broken:** one — stale `.xpi` in `dist/` failing the build-consistency test.
- **Fixed:** `tor/build.mjs` now removes the stale `.xpi` before packaging, making the
  build contract self-enforcing.
- **Status:** dependencies install cleanly, lint clean, **462/462 tests pass across 16
  suites**, build produces exactly one `.zip` installable, background worker loads clean,
  and the native host performed a genuine end-to-end yt-dlp download (progress events,
  job completion, file relocation, on-disk verification). Nothing left outstanding.
