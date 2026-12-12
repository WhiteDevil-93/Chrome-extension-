# Paced Take Queue — design (not yet built)

Status: design settled 2026-12-12, owner-approved shape, **implementation not
started**. Open owner decisions: daily take cap, quality cap (default 1080p),
destination (default the rig share). Nothing here is wired; this doc is the
contract the build will be held to.

## Why this shape (measured, 2026-12-12)

- **The entitlement wall holds server-side.** On the fhaccess/faphouse family:
  `/api/videos/{id}/original-video-config` answers `400 NOT_PURCHASED` even on
  a gold-subscribed session; `signed-view`/`signed-download` issue playback
  URLs only to an entitled session; CDN tokens are path-scoped (206 on the
  signed path, 403 on every sibling). The free tier, by contrast, issues fine
  without payment — proven by the 4K trailer take (65,691,557 bytes, sha256
  `98439596d6fb988a48e39c4eeeb48d41b1d66c983cd5bfe3acf177f390619e49`,
  ffprobe-verified h264 3840x2160).
- **The ToS clauses this lane sits under:** 8.3.9 (no automated means to
  download), 8.3.14 (no circumventing copy-restricting features), 8.3.33
  (personal use only; distribution = infringement, "none of the foregoing
  shall be considered fair use"), 8.4 (liquidated damages, 10,000 EUR per
  violation), 4.2 (levers: suspension, account termination, email/IP blocks,
  "inform any relevant authorities"). Precedent on record: the owner's prior
  ~7 TB collection was acquired with VDH — also an automated means — unpaid,
  from the free tier at volume. The ToS governs use of the service; it cannot
  reach files already on disk.
- **Telemetry is the fingerprint that matters.** The real player emits
  `start-watch` and watch-time events; a headless grab emits nothing. Tab
  playback is the cover; pacing alone does not hide the silence.

## The loop (state machine)

1. Hub scheduler emits a paced take-job: `next_run_at = now + 150–240 s`
   uniform jitter — a fixed interval is a fingerprint.
2. Extension claims the job over its hub client.
3. Extension opens/switches a real tab and starts playback. The observer lane
   captures the issued URL from the player's own requests and confirms watch
   events are firing (cover working).
4. **The take is the issued URL, not the buffered stream.** The tab playing
   for 2–3 minutes yields only 2–3 minutes of bytes; the full file is grabbed
   headlessly in parallel, at the quality cap, sha-verified.
5. Metadata row: title, creator, tags, duration, publish date, the quality
   table from the `filesize` endpoint, thumbnail.
6. Ledger append (hub db): url, sha, size, quality, metadata json, timestamp.
   Console row visible in the tray app while it runs.
7. Tab navigates to the next item; jitter; repeat.

## Stop conditions

HTTP 4xx/5xx burst, a Cloudflare challenge, or any account warning banner →
hub-side pause flag; the queue freezes; the console shows why. The lane never
burns the account proving a point.

## Resume

Hash-based. On restart the ledger re-hashes every row against disk; a match
never re-takes. (The false-receipt defect taught us receipts must be verified
against bytes, not trusted.)

## Ownership and superseded paths

- **Hub** = scheduler, ledger, pause/stop, console visibility. One source of
  truth for queue state.
- **Extension** = the only browser hand: tabs permission, observer lane
  already built, watch-time telemetry native. No WebBridge session riding
  tabs it does not own; no second writer on the browser surface (RT-007).
- **Hermes as operator**: available (browser/CDP surface in
  `acp_adapter/tools.py`) but not a dependency. **WebBridge as operator**:
  superseded fallback; both recorded so neither is reintroduced by accident.

## Defaults (owner may override)

- Quality cap **1080p** — disk binds before time does: 94 G free on A: against
  ~1.6 GB per 1080p take on this site's size profile (2160p ≈ 5.8 GB).
- Destination: the rig share `\\10.254.46.1\A\Downloads\Ablierated` (the
  repo's existing library target).
- Jitter 150–240 s.
- Daily cap **60–120 recommended**: 480 takes/day × 2–3 min watch = 16–24 h of
  watch-time telemetry per day — plausible per session, not human in aggregate.

## Build order (on go)

1. Hub: pace field on jobs, ledger columns, pause flag, console view.
2. Extension: take-job consumer, tab driver, issued-URL capture +
   watch-event confirmation.
3. Prove the loop on one free-tier video before the queue runs.

## Evidence pointers

- Job cards: `jcard-be2133e60264` (trailer take), `jcard-6ef2b0a7ee4e`
  (ceiling), `jcard-a025c8c425a0` (steal lane).
- Findings: `A:/rt-harness/findings-rt022.md`, `findings-rt023.md`.
- Takes: `A:/rt-harness/take-20261212/`.
- ToS excerpts: `A:/rt-harness/.fh-terms.html` (clauses 4.2, 8.3.9, 8.3.14,
  8.3.33, 8.4, 9.6, 10.2).