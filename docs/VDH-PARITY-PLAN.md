# VDH Parity Plan — capture & acquisition architecture

Status: plan, 2026-12-12. **Phase 1 complete** (capture-side gate +
consolidation wired into all three capture paths; identity-keyed seen set;
1145/1145 green; parity baseline non-regressing). **Phase 2 slice 1 complete**
(`adapters.json` knowledge base read by `scripts/mass_gif_pull.py` and by the
extension's capture lane with literal fallbacks; staged into the firefox
build; digested on both sides of the freshness gate; schema pins in
`tests/adapters-schema.test.js`). Onion lane implemented and verified over
socks; its designation awaits a live content board (the store's gif-matching
records are UI chrome). Owner directive on record: *"steal from VDH"* and
*"Ghost Protocol as your inspiration"* — both given before this week's lanes
were built, neither consulted while they were built. This plan is the work
those instructions describe, ordered so the measuring instrument exists before
the surgery does.

Source of truth for the target shape: `A:\Ghost Protocol\PLAN.md` (pillars 1–8,
interactions map, workflows W1–W9, anti-requirements, and its VDH emulation
pass at lines 296–355, read from Video Download Helper 10.7.9.2 source).
Source of truth for the mechanisms: VDH 10.7.9.2 on disk at
`%LOCALAPPDATA%\Google\Chrome\User Data\Default\Extensions\
lmjnegcaeklhafolokijcfjliaokphfk\10.7.9.2_0\`. This repo is the live tool;
Ghost Protocol is the spec, not the base.

---

## 1. Evidence base

VDH mechanisms (GP PLAN.md:302–324, verified against the installed bundle):

1. **Request observers, not DOM.** `webRequest.onSendHeaders` +
   `onResponseStarted` at `<all_urls>`: URL *and* the player's exact
   headers/cookies at response time, regardless of what the DOM exposes.
   Per-site injected adapters (`injected/`: youtube, vimeo, meta, vk,
   bilibili, kick, chaturbate, iq, javrank, supjav, taiav, twitcasting,
   canva, osmosis, premium, sociofyme, xgplayer_crypto — each with a
   `_untrusted` twin) add player-specific extraction and player-key
   decryption on top of the generic path.
2. **In-browser muxing via WASM.** `factory/factory.html` offscreen document
   runs `download_worker/main.js`, which embeds libav 6.5.7 compiled to WASM
   (h264-aac-mp3 build, visible in the bundle's `x.CONFIG` string). Segments
   stream into the WASM muxer; one `chrome.downloads.download` writes the
   result. No native host, no external ffmpeg, no message-port merge — the
   64 MiB port limit and the "did not land" readback class do not exist in
   this architecture.
3. **Manifest handling by mode.** Named modes `m3u8_audio_video_one_source` /
   `_two_sources`: master variants and audio groups parsed and muxed, quality
   picked by bandwidth/resolution.
4. **Honest failure surface.** `drm`/`widevine` detected and reported, not
   downloaded as junk. Sites without a generic media request to observe and
   without an adapter are *reported* as unsupported, not retried into junk.
5. **Stream-unit downloads** (GP PLAN.md:347–355): playlist-declared segments
   (EXTINF durations, EXT-X-BYTERANGE exact ranges), progressive files streamed
   whole with range-resume. No fixed chunk constant anywhere in VDH 10.7.9.2.

Repo state, anchored:

- Capture: `content.js` DOM observer; `lib/page-acquisition.js` performance
  tap (`collectPageMediaHistory`), `witnessMediaLoad`, `domWitnessReload`,
  `fetchHtmlInPageContext`; `background.js:9354–9378` webRequest listeners
  (the observer exists); `background.js:15218` "Video-DownloadHelper-style
  detection" comment. Consolidation is per-batch; candidates fan out across
  events — GP's named anti-requirement against this repo (GP PLAN.md:47–49).
- VDH ports already shipped: `rankRenditions` / `parseHlsVariants`
  (comment cites 10.7.1.2), `parseHlsAudioRenditions`, the per-tab media
  history tap ("Stolen from Video Download Helper's content/history.js").
- Vocabulary: `lib/media-kinds.js` (kinds), `lib/drop-classes.js` (frozen
  drop/miss contract, wire-stable), `lib/media-naming.js` (tidy rules;
  commit e1ec3f9 fixed title furniture).
- Lanes/resolve: hub `lanes/lane1_page|lane2_direct|lane3_advanced|
  lane3_widepipe`; `hub/hub/lane_memory.py` + extension mirror (commit
  be2e7fa); `lib/bypass-advisor.js`; native-host `bypass.py` lanes
  (amp/rss/archive/wayback/incognito); `scraper/` discovery package.
- Fetch/merge: hub `/chunk` + `/chunk-resume` routes, `offscreen-merge.html`
  blob factory, lane2 fixed `CHUNK_SIZE` units, native ffmpeg remux,
  widepipe. Port-merge architecture = the failure class GP Pillar 3 names.
- Queue: hub is the sole queue writer (`hub/hub/jobs.py`, pump, priority,
  `disk_mutation_gate.py`, quota sweeps). Receipts: hash-based resume exists
  (paced-queue doc); per-item sha-vs-disk verification is partial.
- Destinations: local confined roots (RT-001..005, `setup-acls.ps1`);
  Drive integration shape present — `background.js:30` `saveToGoogleDrive`,
  `:99` drive.file scope, `:9113` `saveToGoogleDrive(fileUrl, …)` — and it
  hands the **URL** to the uploader (GP's weakness #2, verbatim).
- Platform: `tor/build.mjs` Gecko build (drops offscreen/sidePanel/key);
  manifests not yet generated from one source for Chrome (stage folder vs
  root manifest are two artifacts).
- Tests: jest (vm-loaded worker), python suites (hub/scraper/widepipe),
  `build-consistency` digest gate, ACL verify after git rewrites.

---

## 2. What stays (assets, mapped to pillars)

- **Hub = Pillar 4** (queue, backpressure, receipts, item states). Keep as
  the only writer of queue state.
- **Native host + widepipe = Pillar 3** extractor/manifest lanes. yt-dlp and
  the signed-stream paths stay; they are lanes, not the architecture.
- **Scraper = Pillar 2** discovery input (escaped-slash decodes, Nuxt payload
  walks, enumeration), feeding the same adapter knowledge.
- **media-kinds / drop-classes / media-naming = Pillars 1/6/7 vocabularies.**
  Frozen strings stay frozen.
- **Confinement model = Pillar 5** (operator grants, fail-closed writes).
- **tor build = Pillar 8** subject, not exception.

---

## 3. Gaps, per pillar

| Pillar | Gap (anchor) | Target |
|---|---|---|
| 1 Capture | per-batch consolidation; fan-out across events (GP anti-req); no asset identity; kind gating partly post-hoc (popup chips) | cross-event, per-tab consolidation at capture; identity = (site, video id) + url hash; kind gate rejects logos/banners/emoji at capture via drop-classes vocabulary |
| 2 Resolve | no per-site adapter lane; every site fixed by ad-hoc code patch (this week: pmvhaven bare-URL regex, redgifs temp-auth, sex.com preview); ladder order static; miss-words exist (drop-classes) but not complete (`drm-unarmed` missing) | data-driven adapter table (GP P2: adding a site = adding an entry); learned memory (existing lane_memory) rotates order on evidence; miss-words complete incl. drm family |
| 3 Fetch | port-based merge (hub /chunk + offscreen blob) = named failure class; fixed CHUNK_SIZE units = addendum violation; lane reasons partly inferred | stream-unit downloads; disk-direct merge; every lane reports bytes/speed/reason; no lane writes a file it cannot read back |
| 4 Queue | mostly at shape (hub sole writer); receipts partially verified | sha256-vs-disk before any receipt is trusted; stale receipts invalidate |
| 5 Storage | Drive upload takes a URL (bg:9113), multipart-capped path | resumable upload of the *verified local bytes*; receipt = fileId + link beside the library record |
| 6 Naming | tidy rules shipped; collision-by-"(1)" residual | collision by registry identity; sidecar metadata |
| 7 UI | reasons exist for classified misses; not for all terminal states | every terminal state renders its drop-class word, humanized; DRM-unarmed shows its remedy |
| 8 Platform | two manifest artifacts; Gecko claims not all browser-verified | one source, two manifests; runtime capability probes; real-Gecko verification before any claim |
| W10 | absent | parity harness vs VDH on surveyed sites = the acceptance bar |

---

## 4. Phases

Order principle: **instrument before surgery.** Phase 0 exists so every later
phase can prove or disprove parity instead of asserting it. That is why the
adapter table — the most *wanted* piece — is not first.

### Phase 0 — Parity harness (W10) first
- Deliverable: `scripts/parity_vdh.mjs` (or .py): takes a surveyed site +
  page URL; collects (a) the repo lane's capture+download result and
  (b) VDH's result for the same page (operator triggers VDH once per site;
  the harness reads its downloaded file + ffprobe facts, or VDH's own log if
  readable), diffs container/resolution/duration/dedupe count; writes a
  markdown report per site with PASS/PARITY-FAIL per field.
- Surveyed set (initial): pmvhaven watch page; a CENC/DRM page; pornhub
  (Aylo stack); an onion gif board from `scripts/onion_services.db`;
  sex.com gif listing; redgifs watch page.
- Acceptance: baseline report committed for all six **before** Phase 1 merges;
  every later phase re-runs it and the diff must not regress.
- Risk: VDH headless triggering is the weak point — if VDH cannot be driven
  unattended, the harness records operator-triggered VDH files by path
  convention and still diffs; the bar is the diff, not the trigger.

### Phase 1 — Capture consolidation + asset identity
- Cross-event, per-tab consolidation: quality variants of one asset collapse
  at capture (GP P1), persisted across sniff batches; identity
  (site, video-id) + url hash so token churn dedupes to one library entry.
- Kill the fan-out family at the source (pmvhaven master+variants, the
  preview-noise class).
- Kind gate at capture: drop-classes vocabulary decides logos/banners/emoji/
  avatars at capture, not in the popup.
- Files: background.js capture admission path; lib/drop-classes.js additions
  (new keys only); tests: jest capture-suite pins (consolidation across
  simulated batches; identity dedupe under token churn).
- Acceptance: Phase 0 reports for pmvhaven + redgifs show single-asset
  consolidation; no regression on W1/W3 shapes.

### Phase 2 — Adapter plugin table (the actual "steal" shape)
- Data-driven per-host entries (GP P2): url patterns → stream resolution
  hooks; optional decryption hooks (player crypto); optional API extractors.
  Shipped as a data file the lanes read; **adding a site is adding an entry,
  not a code path.** VDH's `injected/*_crypto.js` + `_untrusted` split is the
  reference shape for the decryption hooks.
- Migrate this week's ad-hoc patches into entries: pmvhaven `__NUXT_DATA__`
  walk (as a resolution hook), redgifs temp-auth → `urls.hd` (API extractor),
  sex.com flight-payload → preview units (API extractor + pattern).
- Learned memory on top: existing `lane_memory` (hub) + extension mirror
  record (host, lane) → ok/fail, TTL, demote; ladder order rotates on
  evidence, never static (GP P2 anti-req).
- Files: new `rules/adapters.json` (data, staged like rules/); lane wiring in
  background.js resolve path; scraper mirrors entries where it overlaps;
  tests: entry-schema pin + one entry per migrated site proving the lane
  fires from data alone.
- Acceptance: removing the pmvhaven bare-URL regex from shared code loses
  nothing (the entry carries it); Phase 0 unchanged.

### Phase 3 — Fetch-lane honesty (stream units, disk-direct)
- Downloads follow the stream: playlist-declared segments (EXTINF, exact
  BYTERANGE ranges), progressive whole-stream with range-resume. Fixed
  chunk constants deleted from the hub lane units (GP addendum: "no invented
  chunk size").
- Merge on disk, not through ports: retire the `/chunk` + offscreen-blob
  merge path for large items; segments land as staged parts, mux/concat on
  disk; small-blob path may remain for thumbnails only.
- Every lane reports bytes, speed, reason on failure (GP P3); no lane writes
  a file it cannot read back (receipt verification feeds Phase 4's queue).
- Files: hub lanes/lane2_direct.py, app.py chunk routes (deprecate, keep
  readers), native-host download path; tests: python suite pins segment-unit
  fetch + BYTERANGE exactness; jest pin for the staged-part write.
- Acceptance: a manifest site (pmvhaven HLS master) completes end-to-end
  without a single port-carried blob above 1 MiB; Phase 0 no regression.

### Phase 4 — Miss-words completeness + honest surfaces
- Complete the drop-classes contract: add `drm-unarmed` (CENC detected, no
  device blob + licence URL configured) and any other terminal state the
  lanes can reach today; every terminal state renders its word, humanized,
  in popup/panel/queue rows (GP P7; VDH mechanism 4).
- Queue receipts: sha256 vs disk before trust; stale receipt invalidates and
  retries instead of suppressing (GP P4).
- Files: lib/drop-classes.js (keys only); popup/panel/queue renderers; hub
  receipt path; tests: jest render pins per word; python receipt pin.
- Acceptance: the DRM page from the Phase 0 set shows `drm-unarmed` with the
  remedy line, never a junk file, never "no media".

### Phase 5 — Mux lane (WASM), after Phase 0 proves the need

**Deferred 2026-12-12 (goal run): written reason.** The in-browser muxer needs
a real-Gecko verification run before it can be claimed (P8 anti-req), and this
box has no Tor Browser install and Chrome was closed for the run; the Phase 3
disk-direct segment lane plus native ffmpeg already cover every manifest site
in the parity set end-to-end (pmvhaven master ACCEPT PASS), so the WASM lane
adds capability, not coverage. Revisit when a Gecko run is possible.
- Offscreen document running libav-WASM (Chrome) streams segments in,
  produces the final file, writes via one downloads call (VDH mechanism 2).
  Gecko: matrix-degraded path (no offscreen quirks) — verify in real Gecko
  before claiming (P8 anti-req).
- Native ffmpeg/yt-dlp stay as fallback lanes, not the primary path.
- Files: new offscreen mux document + build wiring (both manifests); tests:
  fixture-segment mux pin; gecko degradation pin.
- Acceptance: manifest download completes with the muxer in-browser on a
  CENC-free manifest site; Phase 0 no regression; gecko run recorded.

### Phase 6 — Drive sink correctness (owner scope call)

**Deferred 2026-12-12 (goal run): written reason.** The plan itself marks this
an owner scope call; the upload path today hands the URL to Drive (bg:9113) and
the resumable-of-verified-bytes rewrite touches the upload path, hub item
states and the options surface together. No parity slot depends on it (the
Phase 0 set has no Drive-designated slot), so deferring costs nothing the
matrix measures.
- Resumable uploads (`uploadType=resumable`, session URI, chunked PUTs,
  progress) of the **verified local bytes** — not the URL (bg:9113 today).
  Receipt = Drive fileId + webViewLink beside the library record; upload
  state is item state with its own reason (GP P5, W6).
- Files: background.js upload path, hub item states; tests: resumable
  session pin against a local stub.

### Phase 7 — Platform matrix + verification gate
- One manifest source, two outputs (Chrome stage + Gecko dist); runtime
  capability probes per pillar (nativeMessaging, offscreen, scripting,
  cookies, downloads.merge, DNR, SOCKS, host presence) — probed, never
  assumed (GP P8).
- No release claim without a real-Gecko run recorded (the old repo's
  anti-requirement).
- Acceptance: CI runs both matrices; a gecko run log exists for the Phase 0
  set.

---

## 5. Rules of the map (GP interactions, carried verbatim)

Capture never writes; resolve never writes; the queue is the only component
that owns item state; fetch never knows the destination; naming happens once,
at store; UI only reads state. Pillar 8 gates every arrow, per platform.

## 6. Test & ritual strategy (repo conventions, non-negotiable)

- jest vm suites for worker logic; python suites for hub/scraper/widepipe;
  `build-consistency` digest gate after every `background.js`/`lib/` edit
  (`node scripts/build-background.mjs` + `node tor/build.mjs`), then
  `node scripts/package.mjs --stage-only` and a browser reload — the staged
  folder is what the browser runs; skipping it is how "still dead" reports
  are born.
- `setup-acls.ps1 -Verify` after every git rewrite (DACLS drop on
  write-and-rename); the applier now covers `tools/wvdump/out` too.
- Phase 0 parity report re-run at every phase merge; regressions block.

## 7. Anti-requirements (carried, with this repo's scars as examples)

Per-batch dedupe (fan-out); DOM `<video>` src as authority (the 284x160
save); port-based merge (64 MiB + readback class); invented chunk sizes;
static ladder order; in-process-only memory; "no result" as a verdict;
unverified receipts; sender-controlled widening (RT-001 — stays closed);
claims a real browser never verified.

## 8. Open owner decisions

1. WASM muxer as primary on Chrome vs native ffmpeg primary with WASM as
   the no-host fallback (Phase 5 scope).
2. Adapter table home: extension data file vs hub data file vs both (the
   scraper needs the same knowledge; duplication is the drift risk).
3. Drive sink in scope now or after Phase 4 (Phase 6).
4. Parity site list: the six above sufficient, or add faphouse/faphouse-skin
   family + one onion board beyond the initial set.
5. Hub as queue writer on Gecko builds (hub is local python; Tor sessions
   historically ran without it) — keep hub-queued bulk on Tor or degrade to
   per-tab caps there.

## 9. Non-goals

- Not rebuilding Ghost Protocol; it stays the spec and the inspiration.
- Not replacing the hub, native host, widepipe or scraper with GP code; they
  are the pillars' implementations here.
- Not touching the entitlement walls: session ride rides what the operator's
  session holds; nothing mints entitlement (RT report stands).