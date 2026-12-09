# Integration audit — who talks to whom, and what they guarantee

Audit date: 2026-12-09. Method: every partnership exercised end-to-end in both
directions under realistic messy data (live-capture URL shapes, oversized
manifests, unicode headers, rotated tokens, mixed-outcome batches), plus a
contract diff of every field one side emits and the other reads.

Ratings: **HOLD** = verified, both sides agree, stress case survives.
**FINDING-OPEN** = real defect, not yet fixed (rated by user impact:
silent failure > wrong error > cosmetic). **FIXED** = defect found, fixed,
pinned by a test (filled in as fixes land).

Baselines at audit time: pytest 685 passed / 7 skipped (hub+scraper+widepipe),
jest 854 passed, ruff 2 pre-existing errors in `hub/tests/test_lane3_widepipe.py`
(I001 + unused `pytest` import), sanitizer audit all-PUBLIC.

---

## Partnership 1 — Extension classifier → Hub dispatch

Chain: `lib/drm-candidates.js` → `hubLaneTagFor` (inlined in background.js)
→ `hubEnqueue` → POST `/enqueue` (`EnqueuePayload`/`ItemInput`) →
`jobs.enqueue` → `choose_lane` → lane.

| # | Junction | Finding | Rating |
|---|----------|---------|--------|
| 1.1 | laneTag serialization | Live-capture shapes round-trip byte-exact: `vl.php?file_id=…&x=.mpd` → widepipe, `manifest.mpd?token=…` → widepipe, `video-key.php` → widepipe, plain `.mp4` → server-safe, unicode filenames survive (JSON body, no shell, no URL-encoding layer between classifier and wire). `choose_lane` never falls a widepipe item back to lane 2. | HOLD |
| 1.2 | Signed-redirect query params | `SegmentDownloader._fetch_manifest` follows redirects with `urljoin`, query preserved; the engine side re-fetches the final `api.xvid.com` URL with its own confining redirect handler. No param loss on either hop. | HOLD |
| 1.3 | Context hints on arbitrary URLs | `isDrmCandidate`'s `pageText`/`drm`/`contentProtection` hints tag **any** URL widepipe — a bare page URL (`justfor.fans/post/123`) whose page text says "Widevine" misroutes to the widepipe lane and fails `payload-not-media` instead of lane 2. Currently **dormant**: nothing in background.js ever sets `downloadTask.pageText`, so the hint has no producer today. | FIXED — the hints are the classifier's only promotion path, and promotion now requires a media-shaped URL (`DRM_MEDIA_SHAPE` in `lib/drm-candidates.js`): a bare page URL, however DRM its page text reads, stays out of lane 3 and fails in lane 2 with a named error instead of `payload-not-media`. The URL-shaped rules (manifest, `encryption=`, key endpoint) stay unconditional — they are not hints. Pinned: `tests/drm-candidates.test.js` "audit 1.3: a context hint never promotes a bare page URL" |
| 1.4 | `ItemInput.headers` dead cell | The wire schema accepted `headers` (M-116 promised "persisted, and become headers") — but **no column existed**: enqueue dropped them on arrival and **no lane read `item["headers"]`** anyway. A client that sent headers believed they rode; they were silently dropped. | FIXED — deeper than first rated: v10 migration adds a **sealed** `headers` column (the dict can carry Cookie/Authorization/csrf), enqueue persists it, and both header builders merge item headers last — case-insensitive replace, item wins — covering lane2, the hub segment fetches, and lane3's `--header` pairs. Pinned: `hub/tests/test_item_headers.py` (store round-trip, sealed-at-rest, lane2 wire e2e via echoing origin, both merge units) |
| 1.5 | Metadata asymmetry | Hub reads `metadata.encryptedInput`/`inputPath` (extension pre-save fast path) and `metadata.csrf`/`x-csrf-token`; the extension sends neither (csrf is supplied engine-side by `targets.local.toml`). Documented contract, one-sided today — noted, not a defect. | HOLD |
| 1.6 | Bare `vl.php` without `x=.mpd` | Not DRM-shaped by URL alone (`?file_id=…&t=…` matches no classifier pattern); classification depends on the sniffer's context. The live batch capture always carries `x=.mpd`; `run-jff.ps1` appends it. Shape gap, covered in practice. | HOLD |

## Partnership 2 — Hub lanes → widepipe acquire (subprocess boundary)

Chain: `Lane3Widepipe.fetch_item` → `subprocess.run([python, -m, widepipe, acquire, …])`
→ JSON receipt on stdout (`_last_json`) → item row.

| # | Junction | Finding | Rating |
|-------------|---------|---------|--------|
| 2.1 | Exit-code mapping | CLI exit 0/1/2 all produce a single-line JSON receipt the lane parses. **Exit 3 (seam errors: NoDeviceConfigured / NoLicenceClientConfigured / NoExecutorConfigured / PluginError / GuardrailError) printed `indent=2` JSON** — multi-line — so `_last_json` returned None and the lane reported `widepipe-unparseable (exit 3)`; the seam name survived only in a raw stdout tail. The native host's final-line parse (`host.js` `interpretWidepipeResult`) degraded the same way: `code === 3` → `seam-miss` but `parsed` was null, so `parsed.error` was lost. Reproduced: `_last_json(seam_json_indented) is None`. | FIXED — the CLI emits the seam payload as one JSON line; the lane maps `receipt.seam` to a named `widepipe-seam <Seam>: <detail>` code; `_last_json` also parses an indented trailing block as a backstop. Pinned: `test_boundary.py` one-line assertion, `test_last_json_reads_single_lines_and_indented_blocks`, `test_seam_miss_reaches_the_item_as_a_named_failure` |
| 2.2 | Segment failure class | `widepipe_segments._download_track` re-raised **any** exhausted segment failure as `signing-expired` — including `engine-failed` http-500/504 shapes — after its refresh attempt. That is exactly the misclassification `classify.py`'s docstring warns against (transient → re-resolve loop). `_download_one` already classifies 403 as `signing-expired` correctly; the blanket re-raise erased the distinction. | FIXED — the exhausted-segment raise keeps the original class (`SegmentError(error.error, error.code)`); 403s still name `signing-expired`. Pinned: midway-http-500 test tightened to `engine-failed`, new `test_segment_403_stays_signing_expired` |
| 2.3 | >8 KB stdout | `capture_output=True` uses `communicate()` — no pipe-buffer deadlock at any size. The receipt is one line, `json.dumps` defaults keep it ASCII (unicode paths/filenames escape). Verified by code + a 300-segment manifest parse. | HOLD |
| 2.4 | Unicode session headers | Header values past latin-1 raise `UnicodeEncodeError` at socket send (urllib/requests both encode latin-1). The failure folds into a **named** reason (`UnicodeEncodeError: 'latin-1' codec…`) but does not say which header. Acceptable; noted. | FIXED — `_browser_headers`, the one place both lanes assemble headers, validates every value against the wire's latin-1 encoding and raises `HeaderEncodeError` naming the header before the first request. Lane 2 returns it as a named `engine-failed` (it used to surface as `hub-offline` from the proxy loop); the segment path re-raises it as a `SegmentError` carrying the same name. Pinned: `test_a_header_the_wire_cannot_carry_is_named_not_a_codec_error`, `test_a_header_the_wire_cannot_carry_is_named_before_the_request` |
| 2.5 | 300+ segment manifest | Sequential per-segment download, bounded attempts (3) with backoff, per-segment progress, per-call temp dir removed on failure. No unbounded structure found. | HOLD |
| 2.6 | KID uppercase hex | Extraction lowercases (`UUID(…lower())`, regex accepts both cases); `build_plan` validates either case; both engines match the requested KID case-insensitively. Round-trips. | HOLD |
| 2.7 | CSRF rotation (403) | ClearKey client names `WIDEPIPE_CSRF_TOKEN` in the 403 reason; pinned by `test_csrf_failure_is_named_and_does_not_hang` (hub) and the lane maps it to `engine-failed` with the token named. | HOLD |

## Partnership 3 — widepipe engine (ClearKey + Widevine) → Executor → muxer

Chain: engine plugin → `SignedMessage.keys` → `build_plan` → `Mp4decryptExecutor`
→ mp4decrypt/ffmpeg; hub-side audio path: `SegmentDownloader` + `_mux_audio`.

| # | Junction | Finding | Rating |
|---|----------|---------|--------|
| 3.1 | Key-hex handoff format | Diffed both engines: ClearKey returns `(kid_hex, key_hex)` from base64url-decoded 16-byte values (`_hex16` → `raw.hex()`, lowercase); Widevine returns `(k.kid.hex, k.key.hex)` (pywidevine, lowercase). Identical shape: lowercase 32-hex KID + key, no dashes. `build_plan` validates both; executor masks both spellings. | HOLD |
| 3.2 | Audio-only stream | `choose_tracks` mapped an audio-only manifest to the **same track object** as video (`video = audio` fallback; verified `v is a`). `SegmentDownloader.fetch` then downloaded it twice and `_mux_audio` muxed the ffmpeg-decrypted audio with the mp4decrypt-ed copy of the same track → output carried two audio tracks and no video. | FIXED — `choose_tracks` reports an audio-only manifest as one track (`chosen_audio = None` when it is the chosen video); video+audio untouched. Pinned: `test_audio_only_manifest_reports_one_track`, `test_video_only_manifest_reports_no_audio`, `test_video_plus_audio_manifest_keeps_two_distinct_tracks` |
| 3.3 | Bento4-audio-defect fallback | The workaround (ffmpeg `-decryption_key` for cbcs audio) exists in both launchers (`run-jff.ps1 -AudioInput`, hub `_mux_audio`) and branches on `audio_path` presence. Video-only: skipped. Audio-only: was broken by 3.2. | FIXED (via 3.2) — audio-only now yields one track and no mux pass; video-only and video+audio branching verified by the 3.2 pins |
| 3.4 | Multi-key streams | `_mux_audio` takes `keys[0]` for the audio track regardless of which KID the audio representation uses. JFF is single-key; a multi-KID service could mux with the wrong key. | FIXED — the DASH parser keeps each representation's `cenc:default_KID` on its `Track` (rep-level wins over adaption-level), `SegmentDownloader.fetch` surfaces the audio track's KID, and `_audio_key` picks the acquired key by it: a receipt without KIDs falls back to the first key (the single-key case keeps working), and a manifest KID no acquired key covers is a named `audio-key-mismatch`, never a guess. Pinned: `test_dash_track_carries_the_content_kid_the_manifest_declares` (+ the rep-override and no-ContentProtection cases), `test_fetch_surfaces_the_audio_tracks_kid`, the five `_audio_key` branch pins, `test_the_lane_selects_the_audio_key_by_kid` |
| 3.5 | Command builder paths | Spaces in paths, downloadRoot nesting (`tmp_out` inside the item subdir), relative vs absolute outputs: all argv-list, `shell=False`; the lane always passes absolute paths. Executor resolves tool paths from env/PATH. Verified by the loopback E2E test. | HOLD |

## Partnership 4 — Hub DB/SSE → Extension UI

Chain: `jobs.*` / `app.process_item` → `telemetry.emit` → SSE `/events`
→ `lib/hub-client.js` `onmessage` → `handleHubStatusUpdate` / `handleHubProgressUpdate`.

Event matrix (types the hub emits × fields the extension reads):

| event type | fields extension reads | hub sends them? | verdict |
|------------|------------------------|-----------------|---------|
| `status` | state, bytesDone, bytesTotal, finalPath, errorClass, errorCode, jobId, itemId | all — `finalPath` on complete (incl. `/items/state` replay) | OK |
| `progress` | bytesDone, **bytesTotal**, jobId, itemId | `bytesTotal` **never sent** (`app.process_item.on_progress` omits it) | **4.2** |
| `snapshot` | — (ignored) | sent on every connect | **4.3** |
| `telemetry-gap` | — (ignored) | sent on queue overflow | **4.4** |
| `ledger` | — (unread by design) | sent | OK |

| # | Junction | Finding | Rating |
|---|----------|---------|--------|
| 4.1 | Reconnect resync | SSE drop mid-batch: `hub-client.onerror` closes, forgets the session, retries with backoff — but nothing resyncs parked rows on reopen. `reconcileHubRows()` runs **only at worker startup**. Items that reach terminal state during a disconnect window sit `hub-queued` in the store until the next worker restart. (The resync mechanism is `POST /items/state`, not `/api/jobs` — `/api/jobs` is the hub web console's.) | FIXED (a8b986a) — every SSE open fires `onReconnected`; the worker re-runs `reconcileHubRows()`, so rows that reached terminal state during a disconnect window settle on reopen. Pinned: `tests/hub-resync.test.js` |
| 4.2 | progress.bytesTotal | `handleHubProgressUpdate` reads `data.bytesTotal`; the hub's progress event never carried it, so every hub download rendered indeterminate progress even when the total was known. | FIXED — the progress event carries `bytesTotal` from the item row (declared at enqueue via `totalBytes`); null stays indeterminate by design. Pinned: `test_progress_events_carry_the_declared_total` (real enqueue → worker → telemetry queue) |
| 4.3 | snapshot ignored | The hub sends a full snapshot on connect; the extension drops it. Harmless today because reconcile covers startup — but it is the natural resync vehicle for 4.1. | FIXED (folded into 4.1, a8b986a) — the snapshot payload is still unread, but reconcile-on-open now covers its purpose: every connect and reopen resyncs all rows |
| 4.4 | telemetry-gap unhandled | M-38 promises a dropped event "leaves a mark" so a lagging UI can name the gap; the extension never handles `telemetry-gap`, so events 41–77 vanishing is invisible. | FIXED (a8b986a) — `telemetry-gap` dispatches to `onGap` → `handleHubEventGap`, which names the dropped seq and re-reconciles. Pinned: `tests/hub-resync.test.js` |

## Partnership 5 — Cookie/CSRF capture (extension) → targets.local.toml → engines

Chain: extension capture (`mediaHeadersFor` / item cookies + `metadata.csrf`)
or operator file (`targets.local.toml` `[session].headers`) → CLI `--header`
/ `load_targets` merge → `Session.headers()` → `ctx.session_headers` → both engines.

| # | Junction | Finding | Rating |
|---|----------|---------|--------|
| 5.1 | Header round-trip | Realistic JFF set (cf_clearance, x-csrf-token with unicode, UA, Referer) survives `_parse_headers` (first-colon split keeps `=`/`:` in values), the `targets.local.toml` overlay merge (recursive, leaf-replace), and `_session_for` → `Session.headers()`. Both engines receive byte-identical `ctx.session_headers` including `x-csrf-token` and `User-Agent`. Verified by probe. | HOLD |
| 5.2 | cf_clearance + UA mismatch | Cloudflare binds `cf_clearance` to the UA. The hub lane sends its own fixed `BROWSER_UA` with the captured jar; a mismatch answers 403 and was named **`signing-expired`** (segment path) or **"stale WIDEPIPE_CSRF_TOKEN"** (ClearKey client) — wrong class, no UA-binding hint. | FIXED — a Cloudflare 403 (cf-mitigated, or cf-ray + server: cloudflare) is now a distinct `cf-block` on the segment path, mapped to the protocol's existing `auth-wall` class (its first producer), raised on the first hit with no retry/refresh; both engine plugins' 403 messages name the UA/session binding. Plain 403s still name `signing-expired`. Pinned: `test_cloudflare_manifest_403_names_the_ua_binding`, `test_cloudflare_segment_403_fails_fast_and_named` (hit-count proves fail-fast) |
| 5.3 | CSRF rotates mid-batch | Batch continues: per-item record `ok:false` with the reason naming the token, summary counts, no stall. Static headers across the batch mean every later item fails the same named way — visible, not silent. | HOLD |
| 5.4 | Capture → file path | `targets.local.toml` is operator-maintained (run-jff docs); the extension's capture rides `--header` (native host) or item cookies/metadata (hub lane). Both reach the engines; no third writer exists. | HOLD |

## Partnership 6 — Batch mode ↔ launcher ↔ executor

Chain: `run-jff.ps1 -Batch` → `python -m widepipe acquire --batch` →
`batch.parse_batch` → per-item `acquire` → JSONL log + summary.

| # | Junction | Finding | Rating |
|---|----------|---------|--------|
| 6.1 | Batch exit code | `run-jff.ps1` parses the last stdout line and tests `$json.ok` — but the **batch summary carried no `ok` field** (`summarise` returned total/acquired/failed/skipped only). A fully successful batch (`failed:0`, CLI exit 0) still exited **1** from the script. Reproduced with a stub engine: item ok + summary + exit 0 → script `EXIT=1`. | FIXED — `summarise` returns `"ok": failed == 0`; `run-jff.ps1` unchanged. Pinned: `test_summary_counts_every_line` (both shapes) + `test_run_jff_batch_gates_its_exit_on_the_summary_ok` (drives the real script via a stub engine, pwsh-gated, both exit directions) |
| 6.2 | Five outcomes distinct | success `ok:true`; DRM-manifest/non-media → `manifest refused: payload-not-media (200)`; unreachable host → `TransportError: transport failure…`; missing engine → `seam:"NoDeviceConfigured"`. JSONL distinguishes all five. | HOLD |
| 6.3 | Summary counts | `summarise(total=items+skipped, …)`; pinned by `test_summary_counts_every_line`. | HOLD |
| 6.4 | Mid-list failure | Per-item `try/except` around `acquire` incl. seam errors and bare `Exception`; the loop continues. No poisoning found. | HOLD |
| 6.5 | Temp/cookie leakage | `clear_log()` per acquire; execute-path workdirs removed by the executor's `finally`; run-jff audio temps removed. **Gap**: the plan-only (dry-run) path `build_plan` mkdtemps a workdir that **nothing removes** — a plan-only batch leaks one temp dir per item. | FIXED — `acquire` removes the workdir when `not execute` (describe already captured the path) and also when the executor seam misses before ownership transfers. Pinned: `test_dry_run_acquire_leaves_no_workdir_behind` + the executor-seam test's before/after glob |

---

## Fix plan (priority: silent > wrong error > cosmetic)

| Order | Finding | Fix | Test pin |
|-------|---------|-----|----------|
| 1 | 4.1 | Resync parked rows when the SSE stream (re)opens, not only at worker startup | jest |
| 2 | 4.4 | Handle `telemetry-gap`: named console path + reconcile trigger | jest |
| 3 | 2.1 | CLI prints seam errors as one-line JSON; hub `_last_json` also parses a trailing JSON block | hub + widepipe |
| 4 | 3.2 | Audio-only manifests: single track, no duplicate download/mux | hub |
| 5 | 6.1 | Batch summary carries `ok` (uniform JSON contract); launcher check becomes true | widepipe |
| 6 | 4.2 | Progress events carry `bytesTotal` | hub |
| 7 | 2.2 | Segment failure keeps its own class after refresh fails | hub |
| 8 | 5.2 | 403s name the UA/Cloudflare-binding possibility on both paths | widepipe + hub |
| 9 | 1.4 | Lanes consume `ItemInput.headers` so the wire field is live | hub |
| 10 | 6.5 | Plan-only acquire removes its workdir | widepipe |
| 11 | 1.3 | Context hints promote only media-shaped URLs | jest |
| 12 | 3.4 | The audio mux selects its key by the audio track's KID | hub |
| 13 | 2.4 | An un-encodable header names itself before the first request | hub |

Left open (rated, not scheduled): none — the two follow-ups from the first
pass, 3.4 (multi-key audio selection) and the 2.4 note (the unicode header
error naming the codec instead of the header), both landed after the
scheduled eleven; see their rows above.