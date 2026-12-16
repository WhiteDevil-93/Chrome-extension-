# External Download Hub — architecture

Two-process system. The extension discovers and harvests; the hub performs transfers.

```
EXTENSION (MV3, in-browser)        HUB (external, local machine)
   • discovers/harvests              • performs all transfers
   • enriches metadata               • cookie/header-authenticated fetch
   • enqueues jobs                   • progress telemetry via WebSocket
   • displays job ledger             • streaming to disk, resume,
   • success/failure UI              retries, post-processing
```

The hub is an upgrade, not a dependency. If the hub is absent, the extension reverts
to the in-browser `chrome.downloads` path for small items (the fixed dispatch loop
from the Bug A fixes).

---

## H1 — Transport: localhost HTTP server (127.0.0.1) — primary

**Chosen: Option B, localhost HTTP, with native messaging as the hybrid escape hatch.**

Option A (`chrome.runtime.connectNative`) is real but wrong for this shape: it
Chrome-spawns the hub, so the hub can't be a persistent daemon with a tray icon,
login item, or readiness beacon — all of which H6 needs. Option B keeps the hub
independent and inspectable (`curl` it, read its logs, see its state).

**Port:** `18789` default. **On 18789 conflict the hub walks 18790–18795** and
binds the first free port; it writes the winner to `hub/config.json`. The extension
**probes the 7-port range only during `/pair`**, caches the winner in
`chrome.storage.local`, and **re-probes the range on sustained `/health` fail**
(3 consecutive failures → re-probe → re-cache → re-handshake). Never hardcode a
port in the extension.

**Connection-establishment:**
```js
// extension (background.js) — SW wakes via alarm or user action
const HUB_PORTS = [18789, 18790, 18791, 18792, 18793, 18794, 18795];

async function hubFetch(path, opts = {}) {
  const cfg = await chrome.storage.local.get(['hubToken', 'hubPort']);
  if (!cfg.hubToken || !cfg.hubPort) return { ok: false, state: 'unpaired' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 10_000);
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.hubPort}${path}`, {
      ...opts,
      signal: ctl.signal,
      headers: {
        'Authorization': `Bearer ${cfg.hubToken}`,
        'Content-Type': 'application/json',
        ...(opts.headers || {}),
      },
      // MV3: no redirects across origins, no credentials beyond our token;
      // the browser supplies the Origin header itself — never set it manually
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
  } finally {
    clearTimeout(timer);
  }
}
```
Telemetry runs over **WebSocket** (`ws://127.0.0.1:<port>/ws`), not SSE — SSE is
HTTP-only and dies on SW suspend; a WebSocket keeps the stream open but does **not**
keep the SW alive (see below). **Control messages ride HTTP POST** — ENQUEUE, commands
(`pause`/`resume`/`cancel`/`reprioritize`), chunk pushes and CHUNK_RESUME are HTTP
requests to the hub; **WebSocket is telemetry-only** (STATUS pushes, snapshots, deltas).
The SW channel is that HTTP POST channel; the side panel owns a separate WebSocket for
telemetry display (see H5), independent of SW suspension.

**SW-lifetime survival plan — the honest part:**
Chrome 116+ WebSocket activity does reset the MV3 service-worker idle timer. We
**deliberately do not rely on it**. The contractual keepalive is
**`chrome.alarms` with `periodInMinutes: 0.5` (30s, the MV3 minimum)**. Each alarm
fire → SW wakes → checks hub health (`GET /health`, 3s timeout) → re-arms the next
alarm → re-establishes the WebSocket if it died. The WS surviving is a bonus, not an
assumption. Nothing in the design is allowed to depend on WS-keepalive.

**Hybrid escape hatch (documented, not shipped as peer):** if the alarm heartbeat
proves flaky in the field, the control channel swaps to `connectNative` (open port =
activity, no alarm needed) with localhost HTTP kept for dev/inspection. One primary,
one fallback.

**Reconnect/backoff:** on `ws.onclose`, reconnect with exponential backoff —
1s, 2s, 4s, 8s, cap at 30s, jitter ±20%, max 8 attempts, then mark the hub
`unreachable` and queue locally. The hub is never a hard dependency.

**Offline buffering:** every enqueue lands in `chrome.storage.local` under
`pendingJobs[]` with a monotonic `seq` **before** the hub is contacted. On hub-up
(health 200 + handshake 200) the SW drains `pendingJobs` in seq order and deletes
entries only after the hub acks (idempotent by `jobId`, so re-draining is safe).
The buffer survives SW death and browser restart.

---

## H2 — Who fetches the bytes: three lanes

| Lane | What | Who fetches | Why |
|------|------|-------------|-----|
| **1 — page-tapped** | Anything needing the user's session: site-specific pages, signed URLs minted in page JS, anything behind a referer/cookie gate | **Extension re-fetches in page context** (`chrome.scripting.executeScript` in the originating tab, same as the crawl does today) and **pushes chunks to the hub**; hub writes stream to disk | Bytes already crossed the wire once; re-fetching from the hub would need a cookie export + Referer injection + a JA3-impersonated TLS fingerprint. Extension stays lightweight per chunk. **This is the only lane where TLS fingerprint is free** — the browser's own TLS stack is used. |
| **2 — server-safe** | Public CDN files, S3-style signed URLs with TTL, plain HTTP/HTTPS media | **Hub fetches directly** | No session needed; hub is the natural place for bulk. Honest caveat: hub's TLS fingerprint is not the browser's — for signed-URL hosts that fingerprint-check, use **curl_cffi/curl-impersonate** as a hub dependency (optional; stdlib `requests` for the rest). Freshness contract carries over: TTL tracked, hub re-requests refreshed URLs via the extension callback on 403/410 — see below. |
| **3 — advanced** | HLS/DASH (m3u8/mpd), DRM-lite, segmented downloads | **Hub delegates to binaries**: yt-dlp for m3u8/mpd when available (probe PATH at startup), ffmpeg for remux, aria2/curl for multi-connection segmented download. Optional-graceful — feature flags degrade, never hard-fail | yt-dlp is the only tool that reliably parses m3u8/mpd with session cookies; ffmpeg is the only sane remux; aria2 gives multi-connection segmented fetch. All are subprocess-launched. |

**Per-asset-class mapping (committed):** page-tapped = anything whose URL is minted in
page context or that 403s without the session (site-specific search pages, embed
players). Server-safe = anything that 200s with no cookies (public CDN, direct MP4).
Advanced = anything that is a manifest/playlist or needs DRM-lite. **Lane classification
happens at enqueue**, from harvester evidence — page-minted evidence → page-tapped;
plain public URL → server-safe; unsure → **server-safe**. A lane-2 item that 403s/410s
at the hub is **promoted to page-tapped** via the closed loop (refresh-signed-url), never
re-classified statically.

**The closed loop (refresh-signed-url):** hub detects a 403/410 on a lane-2 asset →
hub POSTs `refresh-signed-url {itemId, hostHints}` to the native bridge (which forwards
to the extension) → extension re-harvests (content-script fetch in the originating tab) →
extension POSTs the fresh URL back to the hub → hub resumes. The hub never guesses a
fresh URL.

**Lane-1 closed-tab fallback:** if the originating tab closes mid-lane-1-job, the
extension marks the item `tab-closed` (a ledger class, not a failure) and the panel
shows a contextual button. Default strategy: **re-open-hidden** —
`chrome.tabs.create({url, active: false})`, wait for load, harvest from the hidden
tab, resume the window from the acked offset. Alternative: demote the item to lane-2
(hub direct fetch via the refresh-signed-url loop) — used when the URL is gone or the
tab cannot be re-opened. The ledger class is `tab-closed`, distinct from `failed`.

**Lane-1 v2 TODO:** replace chunk shipping with a range-request relay keyed by URL.
v1 ships **octet-stream** chunk push (1 MiB chunks, ≤4 in flight) — the ~33% base64
tax is already dead; the v2 relay is a lane-1-only refactor with the same wire shape.

---

## H3 — Job protocol (wire contract)

### 3a — ENQUEUE (extension → hub)
```jsonc
{
  "jobId": "01JZ8Q...",           // client-generated UUIDv7, idempotency key
  "items": [
    {
      "itemId": "01JZ8R...",
      "url": "https://...",
      "urls": ["https://..."],    // alternates (srcset/density), optional
      "namingHint": "Presley elise",   // human title, not a path
      "referer": "https://pmvhaven.com/...",
      "cookies": null,             // optional, lane-1 only: exported cookie jar
      "headers": { "Referer": "https://...", "Accept": "..." },  // optional, lane-2/3
      "proxy": "127.0.0.1:9123",     // optional, lane-2/3: this item's Tor exit; ABL_HUB_SOCKS_PROXY is the hub-wide fallback
      "laneTag": "page-tapped" | "server-safe" | "advanced",   // assigned at enqueue (see H2) — promote-on-403 via closed loop
      "ttlEstimate": 3600,          // seconds, advisory — hub uses it for re-harvest timing
      "priority": 50,               // 0 = highest
      "pageUrl": "https://..."      // for the refresh callback
    }
  ],
  "downloadRoot": "Downloads",      // designated root, NEVER absolute — see H4
  "enqueuedAt": "2026-11-28T07:15:00Z",
  "source": "extension"             // or "manual"
}
```

### 3b — STATUS (hub → extension, pushed over WebSocket; re-sent as snapshot on reconnect)
```jsonc
{
  "jobId": "01JZ8Q...",
  "itemId": "01JZ8R...",
  "state": "queued" | "connecting" | "downloading" | "paused" | "resuming" | "complete" | "failed" | "expired" | "cancelled",
  "bytesDone": 123456,
  "bytesTotal": 7890123,           // null when unknown — real video streams often have no Content-Length
  "etaSec": 42,                    // advisory, null when unknown
  "errorClass": "auth-wall" | "expired-url" | "blocked-cors" | "rate-limited" | "hub-offline" | "hub-internal" | "disk-full" | null,
  "errorCode": "HTTP_403",          // machine-readable
  "retryAttempt": 1,
  "seq": 17,                       // GLOBAL monotonic event id for the wire — snapshot cursor + delta reconciliation (see 7a). Per-job ordering derives from timestamps, not seq.
  "finalName": "Presley elise (2).mp4",   // present on terminal — the hub-resolved FINAL name (collision semantics, H4). NEVER the requested name.
  "checksum": "sha256:ab12...",     // present on complete — the hub's sha256 attestation
  "finalPath": "C:\\Downloads\\Ablierated\\scene\\Presley elise (2).mp4"  // present on complete — absolute path where the hub placed the file (downloadRoot honoured + collision resolution; null when the hub did not place it)
}
```

### 3c — Chunk Push Protocol (lane 1)
The extension pushes **1 MiB chunks, ≤4 in flight** (a sliding window, not
one-chunk-at-a-time). Each chunk body is an **octet-stream** (`POST /chunk/{itemId}/{index}`) —
never a base64-in-JSON envelope. **No invariant is drawn from alarm boundaries** — Chrome
terminates the SW at an arbitrary instant, unsynchronized with the 30s alarm. The contract:
**a chunk is either fully acked-durable or not acked at all.** A chunk interrupted mid-write is
simply not acked; `CHUNK_RESUME` tolerates interruption at any byte offset.
The hub **acks each chunk only after the chunk is written and flushed** to the `.part`; the
ack (`{chunkIndex, bytesWritten}`) is persisted with the resume record (`.part` + the items row)
and **is the resume record**. `CHUNK_RESUME_ACK` reports `bytesWritten` read back from that
durable store — never from in-memory window state, never assumed from the window position.

**Resume (SW wake or WS reconnect):** CHUNK_RESUME is a control message — it rides
HTTP POST (`POST /chunk-resume`); CHUNK_RESUME_ACK is its response body.
```js
// extension → hub  (HTTP POST /chunk-resume)
{ "type": "CHUNK_RESUME", "itemId": "01JZ8R..." }
// hub → extension  (HTTP response body)
{ "type": "CHUNK_RESUME_ACK", "itemId": "01JZ8R...", "bytesWritten": 123456 }
// extension: seeks the page-context fetch to bytesWritten (Range: bytes=123456-)
//            and continues the window.
```

**Failover when the origin rejects Range:** the extension re-fetches to a temp
`.part2` (not a blind append) and the hub atomically swaps `.part2` → `.part`, then
re-issues the next chunk push from the acked offset. Never a corrupt append.

**Cancel semantics (under H3 commands):** a `cancel` command marks the item
`cancelled` at the hub. The next chunk push is **NACKed** with `{cancelled: true}`.
The extension aborts the page fetch and drops the itemId from `pendingJobs`. No
half-written `.part` is left as an orphan — it is renamed or deleted on cancel.

**TODO(lane-1 v2):** replace chunk shipping with a range-request relay keyed by URL.
The ~33% base64 tax is already dead in v1 (octet-stream chunk bodies); the v2 relay is a
lane-1-only refactor with the same wire shape. No v1 commitment.

### 3d — Extension callback request (hub → extension)
```jsonc
{
  "type": "refresh-signed-url",
  "jobId": "01JZ8Q...",
  "itemId": "01JZ8R...",
  "hostHints": { "host": "cdn.example.com", "pathPrefix": "/v/", "pageUrl": "https://..." }
}
```

### 3e — Commands (both directions)
All commands ride **HTTP POST** (extension → hub); hub → extension control pushes
(`refresh-signed-url`, `resume-needed`) ride the native-messaging bridge. WebSocket is
telemetry-only.
```jsonc
// extension → hub
{ "type": "pause" | "resume" | "cancel" | "reprioritize", "jobId": "...", "itemId": "...", "priority": 10 }

// hub → extension
{ "type": "resume-needed", "itemId": "...", "reason": "range-resume" }
```

**Cancel semantics** are specified in 3c (the only command with wire-level behavior).
**Pause/resume**: hub honors Range resume from `bytesDone`. **Reprioritize**: hub
re-orders the queue; in-flight chunks finish, new chunks pick up the new priority.

**Idempotency:** hub dedupes on `jobId` (first-writer wins; duplicate ENQUEUE with the
same jobId → STATUS for the existing job, not a re-enqueue). Crashed hub resumes
partial files via `.part` rename convention + Range continuation: `<file>.part` is
the in-flight artifact; on complete it's renamed to `<file>`; on crash the hub
re-opens the `.part`, issues `Range: bytes=<bytesDone>-`, and continues. The result
hash (sha256) returned on completion is **the hub's sha256 attestation** — the
extension verifies it, never recomputes.

**Boot reclaim (the other half of restart semantics):** the worker pool is process state,
not row state. A hub killed mid-job leaves rows still marked in-flight, and only `queued`
rows are ever re-picked, so those rows would hang in the queue forever. At startup the hub
fails every `downloading`/`connecting`/`resuming` row with class `hub-offline`, code
`interrupted: hub stopped` — the identical wording the browser lane uses when its own
worker dies — so the panel shows a retryable failure instead of a job that never advances.
`paused` rows carry user intent and are never reclaimed. Their `.part` files then fall to
the startup sweep: pruned by default, kept for exactly one restart window under
`keep_failed_parts = true` so a retry can resume rather than start from byte 0.
**RT-RESTART** adds the second half, because "the hub was offline" is a truthful class and a
wrong verdict: the row did not fail, the process holding its socket was restarted, and
`failed` tells the operator to push Retry. Immediately after the reclaim, `requeue_hub_stopped()`
hands back to the queue every row still carrying that exact class AND code — `bytesDone`
included, so it is queued *with* its progress — and it runs **before** the sweep, which keeps
a `.part` only for non-terminal rows. Order is the whole benefit: requeue first and the retry
Range-s from where it stopped; sweep first and the partial is orphaned and the retry starts at
byte 0. The selector is the whole safety story — a row already retried, an `http-410` under the
same `hub-offline` class, and any `paused` row are all left alone, and a second boot cannot
loop because the row is no longer `failed`.

Terminal rows (`complete` / `failed` / `expired` / `cancelled`) age out on
`retention_days`, default 7, and the prune runs **only at boot** — a hub that stays up for
a month prunes nothing for that month and then prunes everything in one cut. `0` keeps
every terminal row forever, which is the right setting for a download library, and the
ledger trim still runs under `0` because ledger rows are queue-pressure samples, not
history. The resolved policy is printed at boot, reported on `/health.retention`, shown in
the console's **History** row and printed by `hub status`
(`history  terminal rows older than 7d pruned at boot`).

The desktop hub is `pythonw -m hub.desktop_app`, and pythonw has no console: both
`hub/hub-live.log` and `hub/hub-live.err.log` measured **0 bytes** after a full boot,
so every policy line above — the SOCKS source, the reclaimed-row count, the sweep
count, the retention decision — was printed into the void. `hub/bootlog.py` tees
stdout and stderr for the length of the boot (attached inside `boot_server()` so both
entry points get it, frozen by whichever entry point blocks) into a 240-line ring,
tagging stderr and counting its own overflow. `/health.bootlog` carries the shape
(`captured` / `frozen` / `count` / `limit` / `dropped`), `GET /api/bootlog?lines=N`
carries the lines, `hub bootlog [N]` prints them, and the console's **Boot log** row
keeps "the route is new" apart from "the process is old" — both mean restart, where
an empty list would have meant nothing. Worker prints stay outside the ring by design:
they are volume, and an unfrozen ring scrolls the policy lines away within a download
or two.

`hidden_pull` is the operator's promise that clearnet bytes ride the exit, and until
RT-HARDEN boot only *mentioned* it: with the flag on and no `socks_proxy` named anywhere
the hub printed a warning and served, which is not a slower fetch but the home line
carrying every media byte; and `ABL_HUB_DIRECT_FALLBACK=1` in the environment re-opened
the second hop that `_attempts_for` had already defaulted off, so a Cloudflare 403 could
leave the exit while the console still read `(hidden)`. Both now live in
`hidden_pull_guard(cfg, environ)` — a refusal (`SystemExit`) for the first, a pin of the
knob to `0` plus one printed line for the second — written as a pure function of the
config and the environment so the policy is testable without booting a server, and
reading its true-words through `hub.egress` rather than an inline copy of them. Boot also
probes the exit it was configured with: `_egress_selftest()` sends one `HEAD` to
`check.torproject.org:80` through PySocks with `rdns=True` — the `socks5h` half, so the
hostname resolves at the exit and not at home — and returns a line instead of raising,
because an absent `socks_proxy` under `hidden_pull` is a config contradiction only the
operator can fix while a daemon still building its first circuit at logon is transient:
refusing boot for the latter would take the queue, the console and 1252 item rows down
with a late Tor, and RT-PROXYDOWN already names the dead hop per item until it recovers.
Finally `_config_hash_check()` records `SHA-256[:16]` over
(`socks_proxy`, `hidden_pull`, `direct_fallback`, `port`) in the `config` table so a flip
between restarts prints `CONFIG CHANGED` in the boot log rather than waiting for someone
to diff `config.json` by hand; the ACL locks that file to the operator and SYSTEM, which
is not the same as nothing being able to edit it.

**RT-ROUTE-AUDIT** makes the privacy tally readable, because the hop line could not answer
its own question. It printed `hops engine 12, tor:9055 5 | 540 unstamped`: 540 silence rows
beside 17 answers, with nothing to say whether the silence covered 18.5 GB of finished
downloads or a queue that never started. `HubDB.route_audit()` splits by **movement** — a row
cancelled before it pulled a byte never touched the network, so its blank route is silence, not
a hole — and reports rows AND bytes (`stamped`, `unstamped`, `movedStamped`, `movedUnstamped`,
`bytesStamped`, `bytesUnstamped`), because the claim being made is about bytes. Measured on the
live table when the field was added: 426 of 557 rows pulled bytes with no hop recorded, 424 of
them `complete`, 18.4 GB of the 18.5 GB in the table, and exactly one moved row stamped through
the exit. `hub status` appends `, of which 426 pulled bytes (18.4 GB)` to the existing
unstamped clause and `hub routes` prints a full `audit` line; the clause is empty when the hub
predates the field, so the client-side CLI degrades to the sentence it already had instead of
printing a zero that reads as "no holes".

**RT-EGRESS-TRUTH** is the number that coverage hides, and the fix that came out of
checking the claim rather than trusting the comment. `route` stores the literal word
`engine` for a widepipe run, and the lane's own RT-ROUTE comment explained it away:
"`widepipe_segments.py` has zero proxy references, so the segment fetcher and the engine
both open their own sockets and, under hidden pull, that is the home line by default". The
first half is **stale** — `widepipe_segments.py` imports `_proxies_for` and passes `proxies=`
to `requests.get` (widepipe_segments.py:387-393), so the segment bytes were proxied all
along. The second half was real and it was the hub's own omission: `fetch_item` built the
child's environment with `WIDEPIPE_ENABLE_LIVE_PATH`, `WIDEPIPE_EXECUTE` and
`WIDEPIPE_ALLOW_DEV_TARGETS` and never set the variable widepipe reads —
`PROXY_VAR = "WIDEPIPE_SOCKS_PROXY"` (widepipe/widepipe/_socks.py:34). By widepipe's own
`resolve_route` rules that meant a clearnet host went `direct` (rule 4, the home line while
the hub printed `(hidden)`) and an `.onion` manifest was a **named refusal** (rule 3), so the
DRM lane could not serve a dark-web host at all. Measured with `hidden_pull` on: `engine` 15
rows / **1,322,697,054 bytes** against `socks5h://127.0.0.1:9055` 8 rows / **991,017 bytes** —
99.93 % of the attributed bytes sitting on a hop that could not say which network carried
them. Three changes follow: `widepipe_env(env, item)` now hands the child the same
`socks5h://host:port` `_proxies_for` gives the plain lane (item proxy first, `.onion` floor,
then `ABL_HUB_HIDDEN_PULL`, and an operator's exported value never overwritten);
`route_audit()` reports `rowsUnproxied` / `bytesUnproxied` over
`route IN ('engine','home','direct')`; and `hub status` / `hub routes` print
`unproxied 1.2 GB on 15 row(s) rides a hop with no exit proof (engine/home/bypassed) - the
widepipe child gets no WIDEPIPE_SOCKS_PROXY`. The wording is **"no exit proof"**, not "never
touched the exit": on an `engine` row the segment bytes probably did ride the exit, and the
database cannot say how many — which is the honest statement of what a `route` stamp is worth.
The boot config-hash also snapshots `widepipe.enabled` and the engine count now, because that
knob decides whether bytes go out a socket the hub owns at all and was moving unobserved:
`config.json` reads `enabled:false / engines:{}` today while the corpus holds 7 `complete`
`engine` rows and 1.23 GB. Re-measured against the same live table a day later the same
query answers 537 unstamped rows / **19,333,861,824 bytes** and 23 unproxied rows /
**2,202,954,826 bytes** — the unstamped bucket is the bulk of the table, which is exactly why
it gets its own clause instead of being folded into `home`.

**RT-WAITING** fixed the one card that was reading its own number wrong. The To-present card
and `hub status` both render `oldestUnpresentedAgeSec`, but the SQL behind it was
`MIN(created_at)` over **all** queued rows — presented ones included — so the sentence "oldest
URL waiting for a browser: 6m 7s" could describe a URL a browser had already been handed
(live at the time: 9 queued rows, all clearnet `cdn.gff.network/p/...` files, 4 already
presented, and nothing downloading through a browser at all). The aggregate now reads
`MIN(CASE WHEN presentedAt IS NULL THEN created_at END)`, so NULL carries a real state — every
queued URL already handed over means *no browser is being asked*, not *waiting 0 s* — and the
CLI line says `waiting  oldest URL no browser has opened: 6m 7s` to match the card's tooltip.
The falsifier is in `test_queue_summary.py`: backdate the oldest queued row two hours, present
it, and HEAD's SQL still returns 7200 s.

**RT-NOTAFILE** split a verdict that had been hiding two opposite failures. The lane decides at
fetch time whether a URL is a stream or a page (`path_is_media`, `MEDIA_PATH_SUFFIXES` —
anything outside the container set is scraped rather than fetched), and then, if markup landed,
reported `auth-wall` / `not-a-file: markup body under a media URL (session-gated host? retry from
the page tab)` regardless of which it had asked for. All 7 rows in `hub.db` carrying that code were
page-shaped — `cluster.aaaconnect.info/inc/nativelive15.html?wm=…`,
`justthegays.tv/embed/<slug>` (4 rows: one page and three retries of it), a namecoin `.onion`
fetched at its root, and `justthegays.tv/playlists` — and none was media-shaped, so the sentence
was false for every row it was ever printed on. The lane now keeps the state it already computed
(`page_fetch`, cleared only when the scrape actually produced a stream URL) and `_markup_verdict`
branches on it: a media URL keeps the session wording verbatim, a page gets
`not-a-file` + `the page was fetched and its markup named no stream (embed/iframe or a
login-walled page - scrape it, a download will not help)`. The side panel is where the lie was
expensive: `FAILURE_CLASSES` had `auth-wall` → lock icon, "Site requires a signed-in session."
and a **Bypass** button, which re-presents a page URL through cookies — the one thing that cannot
help. It goes to **Push to yt-dlp** + **Copy URL** instead, and the table gained the two other
classes the hub was already sending nameless: `proxy-down` (retry, not bypass) and
`engine-missing` (64 rows in the live table, no engine named). `not-found`, `bad-request`,
`hub-internal` and the rest still fall through to prose plus retry/bypass, which is honest but
not informative.

**RT-CIRCUITDROP** named a shared failure that was being counted four times as four origin
failures. At `2026-12-15T23:49:46Z` four concurrent widepipe pulls of `cdn.gff.network/p/bFuoW…`
died in the **same second**, after 11.1 / 15.1 / 19.1 / 19.2 minutes and holding 42.2 MB / 83.9 MB /
90.6 MB / 116.4 MB (the bytes live in `attempts.bytesDone`; `_terminate_item` zeroes the row's
`bytesDone` along with the `.part`, which is why the row itself reads `0 B`), each with
`Connection aborted` / `Connection broken` around `ConnectionResetError(10054, '… forcibly closed by
the remote host')`. Four independent streams, one instant, one host — the shared hop went, not four
origins. None of those strings contains a `PROXY_FAILURE_HINTS` phrase, so all four were filed
`hub-offline` ("the hub could not reach the origin"), and `hub-offline` counts toward the three-fails
lane demotion: one hop-death demoted the lane that carried it. Three changes, all gated so clearnet
behaviour is untouched: `names_proxy_failure(error, *, proxied=False)` widens only when the pull rode
a named hop (`MIDSTREAM_RESET_HINTS`), which `lane2_direct` answers from the hop that actually ran
(`bool(attempt_proxies) and not direct`); the segment lane's three-arm blame moved out of `fetch`'s
`except` into `segment_failure_name(error, item)`, which derives `proxied` from the same
`_proxies_for(item)` the fetch used, so verdict and socket cannot disagree; and
`classify_lane_error(code, error_class="")` can now read `unavailable` from the lane's own class,
because the ledger only ever saw the code — and that code names no proxy at all, so it read
`internal` and charged the lane anyway. The gate is deliberate in both directions: a proxied pull
that merely failed to resolve (`[Errno 11004] getaddrinfo failed`) is still `hub-offline`.

Every recorded try for one item lives in the `attempts` table (RT-ATTEMPT) and reaches the
operator through `hub attempts <itemId>`. That card and `hub replay` had drifted on the same
row: replay printed `retryAttempt + 1` while the card printed the raw 0-based column, so one
download answered **"try 1"** to one verb and **"try 0"** to the other — measured on
`item-rtam-1797288709`, the 967.8 KB file enqueued to prove the trail writes at all
(complete, `sha256:77145c94…`, `route socks5h://127.0.0.1:9055`, `durationMs 7311`, one
attempt row carrying the same bytes). Human surfaces are 1-based now and
`tests/test_cli_attempts.py` pins the two verbs against each other; `/attempts` still answers
the column. The card also prints `attempts.finishedAt` as HH:MM:SS UTC — that column is the
bare epoch float `time.time()` wrote (the live row read `1797288718.1176167`) while
`items.startedAt` is an ISO-8601 Z string, and spacing is what the trail exists for: four
tries in eight seconds is a lane, four tries over two hours is an operator pushing Retry.
The console's own trail panel speaks the same dialect now (`formatAttempt`: 1-based, clock,
and the bytes the try moved, which it did not print at all), and `HubDB.last_attempt_bytes()`
feeds `bytesDone` from the newest try onto every `/api/jobs` row as `lastAttemptBytes` — one
query, filtered when the caller passed `?limit`, whole table for the console. `hub tail` and
the row chip print it as **moved 967.8 KB**, and only when the item row reads 0 bytes: the
zero is disk truth (`_terminate_item` releases the .part and zeroes the column, so the retry
must Range from 0), and the absence of an attempt row is not the same claim as zero.
**RT-SCAR** fixes what that display read on a green row: `jobs.complete_item` has cleared
`errorClass`/`errorCode` since 2026-12-14, but nothing rewrites a finished row, so 35 of 430
live `complete` rows still carried the pair from an earlier try (31 `bad-request/http-416`,
3 `engine-missing`, 1 `hub-offline/'interrupted: hub stopped'`) and rendered as "no widepipe
engine configured for video/*" beside a complete status. The database keeps the scar — most of
those rows predate the `attempts` trail, so it is their only history — and the surfaces apply
one rule instead: **the error pair explains a status, so a `complete` row prints none**; the
finished row's history is `hub attempts`. `cli._row_error()` owns the rule for `hub tail` and
the `hub replay` card (and settles the dialect on the way — a missing half is `hub-offline/-`,
not `hub-offline/None`), and the console's row chip asks the same question of `job.status`.

### 3f — Ledger events (extension → hub)
One `POST /ledger-events` per funnel stage the extension observes — the extension's
reporting channel into the shared ledger (H7). The hub persists these into its `ledger`
table and serves them to the panel as telemetry; the hub writes its own post-hub stages
(`hub-accepted` / `hub-writing` / `hub-complete` / `hub-failed`) locally, no endpoint.
```jsonc
// POST /ledger-events — body is a single event (or an array, batched)
{
  "ledgerId": "01JZ...",           // client-generated, idempotency key for the event
  "jobId": "01JZ...",
  "itemId": "01JZ...",
  "stage": "scanned" | "candidates" | "postFilter" | "queued" | "dispatched"
         | "complete" | "failed" | "tab-closed",
  "ts": "2026-11-28T07:15:00Z",
  "laneTag": "page-tapped" | "server-safe" | "advanced",
  "queueDepth": 3,        // lane queue depth at this stage
  "backpressure": 0,      // 0 = none, 1 = hub slow, 2 = hub paused
  "diskLagMs": 12,       // advisory, extension-side only — hub writes its own
  "detail": { "reason": "tab-closed", "sample": "..." }   // optional, human-readable
}
```
Semantics: **idempotent on (ledgerId, stage)** — a duplicate event with the same
(ledgerId, stage) is a no-op. One event per item per stage, never one per batch; the
hub dedupes by (jobId, itemId, stage, ts) with last-writer-wins on tie. The panel never
re-derives ledger stages from the cache — it renders the chain from the hub's ledger.

---

## H4 — Security

- **Bind loopback only — both stacks: `127.0.0.1` and `[::1]`** (dual-stack loopback;
  the hub listens on both, never `0.0.0.0`, never `*`). No LAN exposure.
  *(Stale in place: amendment **A1** below supersedes the dual-stack half — the
  shipped server binds `127.0.0.1` only.)*
- **Shared-secret handshake token** generated at hub install
  (`hub/config.json`, `token = secrets.token_urlsafe(32)`, 0600 perms). Stored in the
  extension's `chrome.storage.local` as `hubToken` (plaintext — it's local, low-stakes,
  but not hardcoded). Presented on every request and every WS upgrade via
  `Authorization: Bearer <token>`.
- **Origin validation:** the browser-supplied `Origin: chrome-extension://<id>/`
  is validated wherever the browser actually sends it. Verified against a live
  extension service worker: a cross-site **GET** fetch — `/health`, and
  EventSource on `/events` — carries **no** `Origin` header at all, while a
  cross-site **POST** does. So the front-runner guard lives on `/pair` (called
  with POST): a present-but-foreign or absent Origin there → 403. On the
  token lanes, a present-but-foreign Origin → 403, and an absent Origin is
  accepted with a valid Bearer token — the token is the credential. A webpage
  still cannot pair (it cannot read the nonce response cross-origin, and it
  cannot forge an extension Origin), and a webpage-navigation probe with no
  Origin still gets no handshake.
- **CORS — validated preflight, never CORS-none:** every response carries
  `Access-Control-Allow-Origin: chrome-extension://<id>/` (echoed, never `*`) with
  `Access-Control-Allow-Methods` and `Access-Control-Allow-Headers: Authorization,
  Content-Type`; the OPTIONS preflight echoes the origin back and permits
  Authorization/Content-Type. A webpage-navigation request without a matching origin
  gets no CORS pass, so it cannot read any response.
- **Path-traversal armor:** hub accepts **only** sanitized filenames
  (`[A-Za-z0-9._\- ]` + unicode, no path separators, no `..`) and a **designated
  download-root dir** — `hub/config.json` `root_dir` when set, else the folder named
  in `native-host/library-target.txt` (what the operator actually chose), else
  `%USERPROFILE%\Downloads\Ablierated`. Zero absolute-path intake — the extension
  never sends a path, only `namingHint` + `downloadRoot` (a *relative* name under the root).
  `namingHint` is the composed title, never the URL leaf: a manifest leaf is
  `video.m3u8` or `master`, identical for every video on the site.
- **Record sidecar:** an item may carry the scraped `metadata` object (title
  sources, page, site). On completion the hub writes it to `.metadata/<stem>.json`
  beside the file, the same shape the native host writes for a browser download;
  the media name space stays clean and the record does not die with the browser.
  Items routed through a proxy get one extra `Tor` leaf under their folder, so exit
  traffic never mixes into the clearnet run.
- **Signed CDNs:** an item may carry a `cookies` object; both lanes send it.
  sex.com's CloudFront variants 403 without a signed cookie while the master
  answers, and the copies embedded in the page are stale — the extension sends
  the browser jar's own values (`chrome.cookies.getAll` for the media URL).
  Verified 2026-12-04: the player's request carries a different signature from
  the payload, and that one downloads the full 1080p through the hub.
- **Filename collision semantics:** hub-side deterministic disambiguation at `.part`
  creation — `<name>.ext`, `<name>(2).ext`, `<name>(3).ext`, … (first free counter).
  The terminal STATUS echoes the **final resolved name** (`finalName`), never the
  requested name — the panel shows what actually landed.
- **Front-runner risk (honest):** a malicious page can still probe the port and see a
  403. That leaks the port is open — acceptable. Rate-limit: 10 handshake attempts/min/IP
  → 429 — **paired tokens are exempt** (an already-validated token does not consume the
  handshake budget). Invalid handshake → 403 with `{"error":"unauthorized"}` (no error detail).
  No file paths, no job contents, no error stack traces in error strings — just the error class.
- **Pairing nonce (hardening):** during first-run pairing, the hub displays a one-shot
  nonce in the **tray tooltip**. The extension must present this nonce alongside
  `POST /pair` (`?nonce=<value>`) to receive the token. This closes the
  local-token-steal window during pairing — a process that can reach the port but
  can't read the tray tooltip can't get the token. One-shot: the nonce rotates on every
  `/pair` attempt, so a captured nonce is valid for one handshake.
- **No leak on error strings:** every error response is `{ "error": <class>, "code": <code> }` —
  never a traceback, never a path.

---

## H5 — UI: side panel (not popup)

Side panel over popup, for three reasons: (1) the popup dies on close — mid-batch
amnesia, exactly the Bug A lesson; (2) the side panel is the right surface for a
long-lived ledger with per-item progress bars and contextual action buttons; (3) it
survives SW suspension (it's a persistent page, not a popup). Popup becomes a
60-second quick-status glance (connected/unreachable banner + N queued).

**Panel-owned telemetry channel:** the side panel opens its own WebSocket to the hub for
live telemetry deltas — the panel is a persistent document, so this WS is independent of
SW sleep. **WebSocket is telemetry-only**: STATUS pushes, snapshots, and seq-based deltas.
The SW channel — **HTTP POST** — carries enqueue/commands/acks/chunk pushes/CHUNK_RESUME.
Two channels, one hub: **SW channel** (HTTP POST — enqueue/commands/acks) + **panel channel**
(WebSocket — telemetry display). Hub → extension control pushes (refresh-signed-url,
resume-needed) ride the native-messaging bridge, not the WS.

**Live view, fed by WS deltas:**
- Per-item progress bar: `bytesDone/bytesTotal` when known; **indeterminate spinner**
  when unknown (real video streams often have no Content-Length — the common case, not the exception).
- Aggregate stats: N active / M queued / K done / J failed; aggregate throughput MB/s
  (from hub telemetry, sliding 5s window).
- Failure class per item (`auth-wall` · `expired-url` · `blocked-cors` ·
  `rate-limited` · `hub-offline` · `disk-full` · `tab-closed`) — retry actions differ
  per class, so the buttons are contextual:
  - `auth-wall` / `expired-url` → [Re-harvest URL] [Retry]
  - `blocked-cors` → [Re-harvest URL] (lane 1 re-push) [Copy URL]
  - `rate-limited` → [Retry] (with backoff shown)
  - `hub-offline` → [Retry] [Copy URL]
  - `disk-full` → [Free space] [Retry]
  - `tab-closed` → [Re-open in hidden tab] [Demote to lane 2]
  - all → [Push to yt-dlp] [Copy URL]
- Success view: **filename** (the hub-resolved `finalName`), **final path** (under root,
  not absolute), size, duration, **hub's sha256 attestation** (verified by the extension,
  never recomputed).
- **chrome.storage.session** materializes state: `{ [jobId]: { lastSeq, items: { [itemId]: status }, lastUpdated } }`.
  Closing the side panel ≠ amnesia.

**Reconciliation (the part that's usually gotten wrong):** the panel opens → reads
`chrome.storage.session` cache → opens the WS → the hub sends a snapshot (full state
for all jobs the extension has, with a **global** `seq`) → panel applies deltas with
`seq > lastSeq` from the cache → if the gap is > 50 seqs or the cache is stale
(> 5 min), panel requests a full re-sync instead of trusting the cache. The cache is a
display aid, never the source of truth. `seq` is global for the wire; per-job ordering
derives from timestamps.

---

## H6 — Install / bootstrap

1. **Hub download** — single `.zip` (venv + `hub.py`, no PyInstaller — simpler to
   update, no bloat). No admin required.
2. **Launch** — tray icon with quit button (via `pystray` — cross-platform, simple).
   Login item: **optional**, default **off** (user opts in). The tray icon shows hub state
   (green/yellow/red). **Port:** the hub binds 18789; on conflict walks 18790–18795 and
   writes the winner to `hub/config.json`.
3. **Token pairing UX** — first run: hub writes `hub/config.json` with the token,
   broadcasts readiness on localhost (`/health` 200 + `/pair` POST), and the extension's
   popup shows a "Pair hub" button. Click → extension fetches `/pair?nonce=<value>`
   (the one-shot nonce shown in the **tray tooltip**) → hub returns the token →
   extension stores it in `chrome.storage.local` → hub health check goes green.
   No token, no jobs.
4. **Hub auto-detected state in popup banner** — three states: **green** connected
   (token handshake OK) · **yellow** draining buffered jobs (hub up, buffer non-empty) ·
   **red** unreachable (no hub / token rejected) → jobs queue locally, extension reverts
   to `chrome.downloads` path for small items.
5. **Graceful degradation** — the hub is an upgrade, not a dependency. If hub is
   unreachable, the extension reverts to `chrome.downloads` with the fixed dispatch loop
   (the one from the Bug A fixes) — small items land in the browser folder, the host
   relocates them to the library target, as today. No hard-fail.

---

## H7 — Funnel telemetry unified

Extend the Bug-Zero funnel into the hub domain. One ledger schema, both processes write
to it:

```jsonc
{
  "ledgerId": "01JZ...",
  "jobId": "01JZ...",
  "itemId": "01JZ...",
  "stage": "scanned" | "candidates" | "postFilter" | "queued" | "dispatched" | "terminal" | "hub-accepted" | "hub-writing" | "hub-complete" | "hub-failed" | "tab-closed",
  "ts": "2026-11-28T07:15:00Z",
  "laneTag": "page-tapped" | "server-safe" | "advanced",
  "queueDepth": 3,        // depth of the lane's queue at this stage
  "backpressure": 0,       // 0 = no backpressure, 1 = hub slow, 2 = hub paused
  "diskLagMs": 12,        // write lag to disk (ms), advisory
  "detail": { ... }
}
```

UI renders the whole chain end-to-end:
**scanned → candidates → postFilter → queued → dispatched → hub-accepted → hub-writing
→ hub-complete/failed**. Any future stall self-localizes: thin discovery?
(scanned/candidates) · enqueue delayed? (queued) · hub slow? (hub-accepted → hub-writing) ·
disk slow? (hub-writing → diskLagMs). One ledger, not two — the extension writes the
pre-hub stages via `POST /ledger-events` (H3 §3f — one event per item per stage,
idempotent on (ledgerId, stage)), the hub writes the post-hub stages locally, and the
side panel renders the unified chain.

---

## 7a — Diagrams

**Enqueue flow (lane 1, windowed push):**
```
extension SW                  hub
  │                             │
  │── ENQUEUE {jobId, items[]} ─▶│
  │                             │── persist to SQLite
  │                             │── write .part, stream from extension
  │◀── STATUS {state:queued} ───│
  │                             │
  │── WS subscribe (global seq)─▶│
  │                             │
  │── POST /chunk/{itemId}/{index} 0..3 (≤4 in flight) ─▶│
  │◀── ack {chunkIndex, bytesWritten} ─│  ← acks ARE the resume record
  │                             │── write to .part
  │                             │── rename .part → file
  │                             │── sha256 attestation
  │◀── STATUS {state:complete} ─│   (finalName = resolved name)
```

**WS reconnect flow (alarm heartbeat is the contractual keepalive):**
```
SW suspends (30s idle)
  │
  │── alarm fires ───────────────────────────────────────▶SW wakes
  │                                                        │
  │◀── GET /health ────────────────────────────────────────│
  │                                                        │
  │── (if 200) reconnect WS ─────────────────────────────▶│
  │                                                        │
  │◀── snapshot {global seq, jobs=[...]} ───────────────────│
  │                                                        │
  │── apply deltas seq > lastSeq ─────────────────────────▶│
  │                                                        │
  │── re-arm alarm (30s) ─────────────────────────────────▶│
```

**Signed-URL refresh loop:**
```
hub                           extension
 │                              │
 │── POST /refresh-signed-url ──▶│  {itemId, hostHints}
 │                              │── content-script fetch in tab
 │◀── fresh URL ────────────────│
 │                              │
 │── resume with fresh URL ─────▶│  (hub re-issues Range request)
 │                              │
 │── STATUS {state:downloading}─▶│
```

**Hub-crash-recovery flow:**
```
hub dies (kill -9)
  │
  │── extension sees WS close, backoff 1s/2s/4s/8s...
  │── hub restarts (launch via tray or login item)
  │── hub reads SQLite (jobs in 'downloading' state)
  │── hub re-opens each .part, issues Range: bytes=<bytesWritten>-
  │── hub renames .part → file on complete
  │── extension reconnects, gets snapshot (global seq)
  │── panel re-renders from snapshot + deltas
```

**SW suspension mid-chunk-push (lane 1):**
```
extension SW                  hub
  │── POST /chunk/{itemId}/{index} 0..3 (≤4 in flight) ─▶│
  │                                     │── ack {chunkIndex, bytesWritten}
  │── SW suspends ──────────────────────│── .part holds bytesWritten
  │                                     │
  │── alarm fires, SW wakes ───────────▶│
  │── POST /chunk-resume {itemId} ─────▶│
  │◀── CHUNK_RESUME_ACK {bytesWritten} ─│
  │── seek page-context fetch to bytesWritten ─▶│
  │── continue window (no restart from byte 0)  │
```

---

## 7b — Hub skeleton

**Stack: Python 3.11+, FastAPI + uvicorn.** Committed, with honest tradeoffs:
- vs Node/Electron: Electron gives a tray icon + single-file packaging but pulls a
  ~150MB Chromium runtime for what is a local file server. The extension is Node-based,
  but the hub should not depend on the extension's runtime — Python is the right ergonomic
  fit for subprocess-heavy media work (yt-dlp is Python-native, ffmpeg/aria2 are
  subprocess-launched), has SQLite in stdlib, and has zero packaging ceremony beyond a venv.
- vs Go: Go is the right pick for distribution (single static binary, no runtime) but the
  ergonomics for "probe PATH, spawn yt-dlp, stream to disk, retry with backoff" are less
  fluent — Go's stdlib is good for this, but the iteration speed is worse. Go is the right
  answer *if* a single binary is distributed to non-Python users; for this user, Python wins.

**Directory layout:**
```
hub/
  hub/
    __main__.py          # entry: tray + server + login item
    app.py               # FastAPI app factory (CORS validated-preflight, origin validation, rate-limit)
    auth.py              # token handshake, Origin validation, one-shot pairing nonce
    protocol.py          # pydantic schemas (ENQUEUE/STATUS/commands/callback/CHUNK_RESUME/LEDGER_EVENT)
    jobs.py              # job manager + ledger writer
    db.py                # SQLite schema + migrations
    telemetry.py         # funnel stages + throughput (sliding 5s window)
    disk.py              # .part rename, Range resume, atomic-swap, hash, collision disambiguation
    binaries.py          # PATH probing (yt-dlp, ffmpeg, aria2c, curl)
    lanes/
      lane1_page.py      # page-tapped: receive pushed chunks, stream to disk
      lane2_direct.py    # server-safe: direct fetch, re-harvest loop
      lane3_advanced.py  # yt-dlp/ffmpeg/aria2 subprocess launcher
      lane3_widepipe.py  # DRM candidates: widepipe acquire --execute
      widepipe_segments.py  # manifest -> init + segments, with expiry refresh
  tests/
  config.json            # token (0600), root dir, port, one-shot pairing nonce
  pyproject.toml
```

**Persistence — SQLite, WAL mode, one job = one row, one item = one row.** Sized for
thousands of pending items:
```sql
CREATE TABLE jobs (
  jobId TEXT PRIMARY KEY,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  lane TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 50,
  namingHint TEXT, source TEXT, downloadRoot TEXT,  -- relative, not absolute
  idempotency_key TEXT UNIQUE
);
CREATE TABLE items (
  itemId TEXT PRIMARY KEY,
  jobId TEXT NOT NULL REFERENCES jobs(jobId),
  url TEXT NOT NULL, urls TEXT,           -- JSON array
  lane TEXT NOT NULL, status TEXT NOT NULL,
  bytesDone INTEGER DEFAULT 0, bytesTotal INTEGER,
  errorClass TEXT, errorCode TEXT, retryAttempt INTEGER DEFAULT 0,
  partPath TEXT, checksum TEXT,           -- sha256 attestation on complete
  finalName TEXT,                         -- resolved name (collision semantics)
  proxy TEXT,                             -- per-item Tor exit; ABL_HUB_SOCKS_PROXY is the hub-wide fallback
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_items_state ON items(status);
CREATE INDEX idx_items_job ON items(jobId);
CREATE TABLE ledger (
  ledgerId TEXT PRIMARY KEY, jobId TEXT, itemId TEXT,
  stage TEXT NOT NULL, ts TEXT NOT NULL,
  queueDepth INTEGER, backpressure INTEGER, diskLagMs INTEGER, detail TEXT  -- JSON
);
CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);  -- token hash, root dir, throughput window
```
WAL mode, `busy_timeout=5000`. Row-level growth goes through the `schema_version` table:
opening a v1 DB applies v2 (the `proxy` column) in place, a fresh DB is born at v2, and
neither path loses existing rows. Prune terminal rows older than 7 days (keep last 1000
terminal events for telemetry). Thousands of pending items = trivially fine in SQLite;
the real constraint is the `.part` disk I/O, not the database.

**DECIDED (see R7 below):** the hub never writes to the share directly. It stages to a
local temp path, remuxes/muxes locally, and relocates to the library target
(`\10.254.46.1\A\Downloads`) only after the artifact is final — the same policy the
extension now enforces structurally. A failed remux is a content-validity signal, never
a transport one; SMB flakiness lives only in the relocate step.

---

## 7c — Defense matrix (revised, with hub-lane fetches)

| Mechanism | D1 Referer | D2 CORS | D3 Session | D4 Obfuscation | D5 Rate-limit | D6 Fingerprint |
|-----------|-----------|---------|-----------|----------------|---------------|----------------|
| **Lane 1 (page-tapped): extension re-fetch in page context, push chunks to hub** | GREEN — browser's own referer/origin context | GREEN — same-tab CORS grants | GREEN — rides the real session, no cookie export | GREEN — page-context harvest, not synthetic | GREEN — per-host token bucket + jittered backoff (lib/adaptive-throttle.js), Retry-After honored | GREEN — identical to page activity |
| **Lane 2 (server-safe): hub direct fetch** | GREEN — per-host Referer/Origin rules are generated programmatically from observed page→asset relations (R3); the hub must apply the produced pairs | YELLOW — stdlib `requests` doesn't inherit CORS; needs explicit headers | GREEN — signed URLs carry TTL tracking; a 403/410 triggers a page-context re-harvest (R1/R4), so the refresh loop exists | YELLOW — direct fetch is fine for direct URLs; srcset/JSON-LD still needs extension-side harvest | YELLOW — hub-side needs the same adaptive concurrency | YELLOW — TLS fingerprint differs from browser (curl_cffi/curl-impersonate mitigates) |
| **Lane 2 (server-safe): hub replay with exported cookies + impersonation** | GREEN — Referer + Origin injected | YELLOW — still needs CORS header handling | GREEN — cookie export (chrome.cookies.getCookieStore), SameSite-appropriate | YELLOW — same as above | YELLOW — same as above | YELLOW — JA3 fingerprint caveat (curl_cffi) |
| **Lane 3 (advanced): yt-dlp/ffmpeg subprocess** | GREEN — yt-dlp handles referer/origin natively | YELLOW — yt-dlp is CORS-unaware for direct URLs; needs extension-side harvest for CORS walls | GREEN — yt-dlp accepts cookies (browser profile or exported) | GREEN — handles m3u8/mpd/srcset natively | YELLOW — yt-dlp has no per-host token bucket; wrap it | YELLOW — subprocess fingerprint differs from browser |
| **Lane 3-widepipe** | DRM candidates (`drm-candidate`: manifest, `encryption=`, key endpoint) | **Hub runs the widepipe engine** (`python -m widepipe acquire … --execute`) | Engine per host from `widepipe.engines`; the item's own cookies/referer feed it; ClearKey CSRF from `targets.local.toml`. JSON receipt (`ok`, `executed`, `output`, `keyCount`) maps to the item row and `finalPath`. Missing engine is a named skip, never a lane-2 fallback. The hub can fetch its own segments (manifest parser + SegmentDownloader); the extension-pre-saved file remains the preferred fast path, and `segmentsFetched`/`segmentsSource` show which one ran. |
| **Lane 3 (advanced): aria2/curl segmented** | YELLOW — needs programmatic Referer | YELLOW — same as above | GREEN — aria2 accepts cookies | YELLOW — handles m3u8 natively | YELLOW — no adaptive concurrency | YELLOW — curl fingerprint |

**Where hub fetching weakens positions (the honest part):**
- **TLS fingerprint** — hub fetching with stdlib `requests` is distinguishable from a browser. Mitigation: curl_cffi/curl-impersonate (lane 2), or keep lane 1 as the default for anything fingerprint-sensitive.
- **Cookie export surface** — lane 1 avoids this entirely (no cookie export needed); lane 2 requires exporting `chrome.cookies.getCookieStore` (SameSite-appropriate, container/profile correct — Firefox-parity noted). Cookie export is the weakest point in the hub model: it's a one-way leak of the session into a local process. Acceptable for a local hub, but it's a real surface.
- **Referer/Origin** — lane 1 gets it for free. Lane 2 no longer guesses: the pairs come from per-host rules generated from the observed page→asset relation (R3); the hub still has to apply them, and a 403 *with* the rule armed is classified `referer-defeated` and escalated, never blindly retried.

---

## 7d — Verification gauntlet (hub-lane assertions)

Extend each test site with hub-lane assertions:

1. **Connection survivability across SW idle timer** — open the side panel, start a
   batch, kill the SW (chrome.runtime.reload / 30s idle), wait 60s, verify: WS
   reconnects via alarm heartbeat, jobs continue from last **global** `seq`, panel
   shows last-known-status cache + live deltas. **Pass = no job lost, no duplicate, no
   stale "complete".**
2. **Hub kill -9 mid-batch** — start a batch, `kill -9 <hub pid>` at 50% progress,
   restart the hub, verify: hub recovers from SQLite, re-opens `.part` files, issues
   Range continuation, completes the batch, extension shows the full chain from the
   snapshot. **Pass = every item either completes or is marked failed with the right
   class, no duplicate files, no lost `.part` files.** Reality check on the current build:
   SIGKILL kills the worker pool along with the hub, so its rows take the boot-reclaim path
   (failed, class `hub-offline`) and the `.part` is pruned at boot unless
   `keep_failed_parts = true`; **Pass = the operator's retry re-acquires the item to the
   same final name with no duplicate.**
3. **Offline-extension-buffer-drain** — take the hub down (kill it), enqueue 5 items,
   verify: 5 jobs land in `chrome.storage.local`, extension reverts to `chrome.downloads`
   path for small items, hub comes back, verify: buffer drains in seq order, each job
   acks, storage clears. **Pass = 0 lost, 0 duplicated, no re-download of completed items.**
4. **Lane-1 page-tapped push** — start a batch, verify: extension pushes chunks, hub
   writes `.part`, **hub's sha256 attestation** verified by the extension on complete,
   panel shows the attestation badge. **Pass = attestation verified, no file corruption.**
5. **Lane-2 signed-URL refresh** — enqueue a lane-2 item with a TTL of 30s, wait 31s,
   verify: hub POSTs `refresh-signed-url`, extension re-harvests, hub resumes with
   fresh URL. **Extended:** mock CDN (a) honors Range → hub resumes with Range
   continuation; (b) rejects Range → hub re-fetches to temp `.part2`, atomic-swaps
   `.part2` → `.part`, resumes from the acked offset. **Pass = resume, not failure;
   no corrupt append.**
6. **Lane-3 yt-dlp** — enqueue an m3u8, verify: yt-dlp probes, subprocess launches,
   ffmpeg remuxes, file lands under root with the right extension. **Pass = file lands,
   yt-dlp binary absent → feature flag degrades to lane 2, not hard-fail.**
7. **Disk-full** — fill the designated root, enqueue an item, verify: hub returns
   `disk-full`, panel shows the class, contextual [Free space] button. **Pass = class
   correct, no file corruption, no partial rename.**
8. **SW suspension mid-chunk-push (lane 1)** — start a lane-1 batch, suspend the SW
   mid-window (after chunks 0..N are pushed, before the window closes), verify: SW
   wakes via alarm, POSTs `CHUNK_RESUME {itemId}`, hub replies `{bytesWritten}`,
   extension seeks the page-context fetch to that offset and continues the window.
   **Pass = no corrupt `.part`, no restart from byte 0, no duplicate bytes.**

---

## R7 — Staging policy (recorded decision)

Downloads stage LOCALLY (temp), remux/mux locally, relocate to the final destination
(share) after success. Remux failing over SMB (\10.254.46.1\A\) conflates
content-validity with transport flakiness — a failed remux is a content-validity signal,
never a transport one; the relocate step is where transport flakiness lives. The extension
relocates through the native host after the artifact is final (after remux/mux), so the
share receives the finished bytes, never a pre-remux copy. The hub enforces the same
structurally: local write, then relocate — never a direct write to the share.

## OPEN items (recommendations, not decisions)

- **OPEN — hub write location:** browser folder + relocate (recommended, preserves the
  library-target flow) vs direct write to the SMB share. Decide before the first real transfer.
- **OPEN — lane-1 v2 range-request relay:** octet-stream chunk push is v1 (committed; the
  ~33% base64 tax is dead, chunks ride `POST /chunk/{itemId}/{index}`). The v2 TODO is a
  lane-1-only refactor to a range-request relay keyed by URL — **same wire shape, no v1
  commitment**. Recommendation: keep octet-stream in v1, revisit after the first real batch.
- **OPEN — tray icon library:** pystray (committed) vs Win32 tray. Recommendation:
  pystray; revisit if the user wants a native look.

---

## Implemented Wire Contract v1.0

This appendix records the normative wire contract as implemented and proven by the
transport proof suite (pytest green, mock-CLI roundtrip, SIGKILL resume, cancel-NACK,
origin-match/reject, concurrent-names). Deviations from the original design doc are
numbered amendments.

### Endpoints

- `POST /enqueue` — idempotent on jobId; returns accepted/duplicate
- `POST /chunk/{itemId}/{index}` — octet-stream chunk push; returns chunkIndex + bytesWritten
- `POST /chunk-resume` — returns CHUNK_RESUME_ACK with durable bytesWritten (contiguous prefix)
- `POST /command` — complete/pause/resume/reprioritize
- `POST /cancel` — cancel item; returns cancelled event
- `GET /health` — auth check + liveness
- `POST /pair?nonce=` — one-shot pairing handshake (POST-only; GET is 405)
- `POST /ledger-events` — batched ledger events (not a stream)
- `GET /events` — SSE stream of all telemetry events

### Auth

- Bearer token in `Authorization` header on every request
- Origin validation: `Origin: chrome-extension://<id>` required, with or without the trailing slash Chrome sometimes omits; both sides are canonicalised before comparison and the CORS echo uses the request's exact bytes
- CORS: exact Origin echo on every response (not just preflight), `Vary: Origin`
- Pairing nonce: one-shot, rotates on every attempt

### Chunk semantics

- Chunks are 1 MiB aligned (CHUNK_SIZE = 1048576)
- Out-of-order writes supported; `write_chunk` uses r+b/w+b (never ab)
- Truncation to bytesTotal happens in `complete_item` (rename_part)
- `resume_ack` walks contiguous on-disk prefix, stops at first hole
- `complete_item` requires bytesDone == bytesTotal (or full prefix when total unknown); 409/incomplete otherwise

### Naming

- Hub-resolved final names with collision disambiguation: `name.ext`, `name (2).ext`, ...
- Enqueue-time reservation: both final and .part existence treated as taken; the set is rebuilt from non-terminal rows at startup
- Cancel releases reservation; name becomes reusable

### Amendments

- **A1**: 127.0.0.1-only IPv4 bind supersedes the dual-stack MUST (closes F-36 as documented divergence)
- **A2**: SSE retained over WS for telemetry; token accepted via validated `?token=` query param (closes F-18)
- **A3**: the origin is accepted in either slash shape after canonicalisation (Chrome serialises both depending on surface). A3 is proven by `test_origin_slash_is_optional_after_pairing_*`

### Proven by

- 21/21 pytest tests green (auth, chunks, lane2)
- Mock-CLI roundtrip: enqueue → 5 chunks → resume → complete → sha256 attestation
- Out-of-order chunk writes produce exact byte concatenation
- Resume after hole-fill reports contiguous prefix only
- Concurrent same-name jobs get distinct names; cancel releases name
