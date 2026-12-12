# The Operator Workflow

Assuming you mean the daily operational workflow — browser open, media to grab, system fully deployed — here it is, built from how the code actually behaves, in decision-tree form:

## Stage 0 — One-time readiness (per machine)

1. **Install order matters:** apply `setup-acls.ps1` and verify it, install the repository hooks, then native host (registers its manifest), then hub (starts on 18821, self-announces), then extension (unpacked reload). The exact commands are in `docs/HOW_TO.md`; the post-merge hook verifies DACLs after Git rewrites them. The extension's self-reload marker handles version bumps, but a fresh machine goes host → hub → extension.
2. **Verify in 30 seconds:** popup → the extension reports native host reachable + hub session live. Cell 1's boot line (`world=… device=…`) is your widepipe aliveness check. Green on all three = full toolkit; missing hub just disables one optional lane, missing host disables yt-dlp/ffmpeg/move-to-library.
3. **Log into sites you have entitlements for, in this browser profile.** `captureSiteAuth` rides along automatically on every page visit — your session cookies *are* the download capability. This is what separates a paid 1080p stream from the free previews; nothing in the pipeline mints entitlement it doesn't have.

## Stage 1 — The page

Open the media page. **Play for 3–5 seconds.** This is not superstition: the sniffer's map populates from the player's own requests, the popup's 3-second auto-settle needs candidates, and DOM-only scraping is the weakest source. Playing = the page introduces you to its real CDN URLs.

## Stage 2 — Pick the right lever (decision tree)

```
Open popup → DETECTED section
│
├─ List shows real files (mp4/m3u8 names, sane sizes)?
│   ├─ Want one item → Item tab, set chip filter, download
│   ├─ Want this page's haul → "Download this page" (filter chips do the grading:
│   │     Auto is right 95% of the time — it ranks manifests over segments,
│   │     full streams over previews, floors scanned images)
│   └─ Want the linked gallery/listing too → check ☐ Include media from
│       linked pages BEFORE clicking Download this page (arms the one-level
│       crawl, bounded by maxRelatedPages)
│
├─ List empty, page obviously has video?
│   ├─ Check: is the player MSE/blob-based? (explainer text shows) 
│   │     → open "Single" tab → Download with yt-dlp. yt-dlp's extractors
│   │       resolve the page server-side; this is THE answer for blob players.
│   ├─ Tab predates the extension reload? → Sniffer may be blind;
│   │     reload the page once, re-open popup
│   └─ Infinite-scroll listing? → let it scroll/load first, OR the crawl
│         drives scroll itself on listing-shaped pages
│
└─ List shows junk (thumbnails, "preview_" files)?
    → tighten the chip filter; previews get auto-demoted when a real
      candidate ≥5MB exists, but image galleries may need Images chip explicitly
```

## Stage 3 — Background acquisition

Once queued, **the system runs itself.** Watch order, intentionally: DON'T micro-watch. The tiles are the truth (counts span the whole store, not the visible 8 rows). Expect this progression per row: `queued → dispatched → downloading → complete`. If a row sits in any intermediate state > 2 minutes for a file that size warrants, *then* investigate — one click on its row for the error line.

Let the machinery do its jobs: 429s trigger backoff automatically, expired signed URLs trigger the page re-harvest ladder automatically, hotlink 403s get Referer treatment from the session rules. A transient failure is a phase, not a verdict — **the second failure of the same asset is the meaningful event.**

## Stage 4 — Escalation ladder for humans (mirrors the code's ladder)

When a row fails terminally:

1. **Click the row, read the error class** — it's engineered to be truthful post-payload-paranoia (`payload-not-media` = wrong address; `blocked-403` = entitlement/session; `remux failed` = read the note, the file is probably kept as .ts)
2. **Sign-in test:** does the video play in the tab? Playing-but-failing = session cookie issue → visit/log in on the site, retry. Failing-in-tab-too = entitlement wall; stop, it's honest
3. **Retry button** re-queues with `force: true` past dedup — one retry is sanctioned
4. **Still dead → yt-dlp button** — the external extractor is the honest last instrument for a reason
5. **"Already in library" ghosts:** Clear finished (drops failed rows' dedup claims but *keeps* completed receipts), or Remove on the specific row — never wipe storage blindly, the records ARE your anti-redownload anchors

## Stage 5 — Library hygiene (weekly, 2 minutes)

- Files land in browser Downloads **temporarily**, then relocate to the library target after remux — check the library target is reachable (mapped drive letters are session-bound; if the share died mid-week, files are safe in the browser folder, re-arm and they'll relocate next pass)
- Sidecars (.thumb/.subtitle/.json) travel with files — don't dedupe them manually, the library index owns them
- `Clear finished` monthly keeps the popup fast; **the dedup index (`recentDownloads`, 5000 entries) is what you must never prune casually**

---

## The Maintenance Rhythm (thin, because the system watches itself)

| Cadence | Act |
|---|---|
| Every session boot | World stamp line appears (cell1/git); cite hash before touching code |
| Weekly | Scan `run-summary` host-log lines: `filteredOut/detected > 0.5 + downloaded:0` recurring = deep-harvest trigger approaching |
| Monthly | #15 fallback-hit count check (`download-start` events with `pathMode:'data'`); #4 residual check (any `awaiting-session` on sites where video plays?) |
| Any incident | One deviation from green → capture stack/log *before* theorizing; two matched points before drawing a line; discrimination test before believing any fix |

**The meta-rule the whole session taught:** *the system grades evidence — user clicks are sacred, scans are graded, sessions are captured, failures are classified, and green is proven, not presumed.* Operate the same way: trust the tiles over the list, the error class over the guess, the log excerpt over the memory.

That's the whole dance. Want this condensed into a cheatsheet image/diagram, or expanded at any single stage (e.g., a dedicated playbook per site-family: MSE players, signed-CDN sites, gallery scrapes)?
