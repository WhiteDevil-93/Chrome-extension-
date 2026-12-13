# EXPECTATIONS — the contract this repo keeps with its user

This ledger, not the test count, is how this repo is assessed. Each expectation
is stated in the user's words, then owned by a command that must go **red** when
the expectation breaks, and **falsifiable** by a planted violation that must
redden that owner. A green suite that owns none of this is a net woven in one
direction only — see `docs/WHY_TESTS_PASS_WHILE_THE_REPO_FAILS.md`.

Run the gate:

```
python scripts/expectation_gate.py            # ownership + satisfaction
python scripts/expectation_gate.py --plants   # + falsification (mutates, restores)
```

Requires a clean tracked tree. `Owner kind: measure` means the owner prints
numbers but asserts none — it cannot go red, so it is **not falsifiable** until
a budget assertion lands.

---

## E1 — Passive detection is nearly free
The sentinel does no measurable work on a video-free page, caps its memory,
and skips blacklisted hosts.

- Owner: `node scripts/sentinel-perf.mjs`
- Owner kind: assert
- Plant: inject a gross cost regression into the request handler (the stand-in for "the sentinel stopped being nearly free"); the per-op budget must blow and the owner must exit 1.
- Plant command: sed -i "s/const entry = sentinelRecord(tabId, details && details.url, details && details.pageUrl);/let _s = 0; for (let _p = 0; _p < 150000; _p++) _s = (_s + _p) | 0; globalThis.__plantSink = _s; const entry = sentinelRecord(tabId, details \&\& details.url, details \&\& details.pageUrl);/" lib/stream-sentinel.js && node scripts/sentinel-perf.mjs

## E2 — One-button queueing hides the machinery
A detected video is one click from a download; the lanes, tokens and engines
stay invisible to the person.

- Owner: `npx jest tests/stream-sentinel-e2e.test.js -t "two videos on one page"`
- Owner kind: assert
- Plant: break the lane promise — a DRM manifest must come back tagged widepipe; neuter the widepipe return and the e2e must go red.
- Plant command: sed -i "s/return 'widepipe';/return 'server-safe';/" background.js && npx jest tests/stream-sentinel-e2e.test.js -t "two videos on one page"

## E3 — The badge is an honest status light
The toolbar badge counts tabs with detections, reflects live hub jobs, and goes
green on completion — and never lies about a state that has ended.

- Owner: `npx jest tests/stream-sentinel-e2e.test.js -t "the badge is the status light"`
- Owner kind: assert
- Plant: a settled job never leaves the count — neuter the hubActiveJobs decrement and the badge stops telling the truth on settle; the e2e must go red.
- Plant command: sed -i "s/hubActiveJobs = Math.max(0, hubActiveJobs - 1);/hubActiveJobs = hubActiveJobs;/" background.js && npx jest tests/stream-sentinel-e2e.test.js -t "the badge is the status light"

## E4 — Smart naming comes from the page
A queued stream is named from the page title and carries the tab URL as the
referer — zero further input from the person.

- Owner: `npx jest tests/popup-sentinel-panel.test.js`
- Owner kind: assert
- Plant: drop `sharedFallbackTitle` from the queue contract; the naming test must go red.
- Plant command: sed -i "s/sharedFallbackTitle: title,/sharedFallbackTitle: null,/" popup.js && npx jest tests/popup-sentinel-panel.test.js -t "Queue click"

## E5 — A video you queue is a video you get, on real pages
On a real page with a real session, real tokens and a JS player, the file that
lands is the video — not a poster, avatar or thumbnail, and not a silent park.

- Owner: `npx jest tests/background-functions.test.js -t "a video you queue"`
- Owner kind: assert
- Plant: neuter the still-image queue guard so the morning's avatar can ride a video task into the library; the corpus-replay owner must go red. (Shares the still-guard falsification point with E6 — one wall, two expectations leaning on it.)
- Plant command: sed -i "s/downloadOptions.kind === 'video' && isImageMedia/downloadOptions.kind === 'videoXX' \&\& isImageMedia/" background.js && npx jest tests/background-functions.test.js -t "a video you queue"

## E6 — The library tells the truth about what landed
What is saved is named honestly (no still wearing a video's name), parked rows
carry a named outcome, and the sidecar records what actually landed.

- Owner: `npx jest tests/background-functions.test.js -t "stills"`
- Owner kind: assert
- Plant: neuter the still-image queue guard so a still can ride a video task; the guard test must go red.
- Plant command: sed -i "s/downloadOptions.kind === 'video' && isImageMedia/downloadOptions.kind === 'videoXX' \&\& isImageMedia/" background.js && npx jest tests/background-functions.test.js -t "refuses stills"
## E7 — A write outside the granted roots is refused
`confinePath` is the boundary for every mutating handler; a path outside the
environment roots fails closed instead of writing wherever it was told.

- Owner: `npx jest tests/native-host-confine.test.js`
- Owner kind: assert
- Plant: neuter the boundary — `confinePath` returns success before the root check, so every outside path is accepted.
- Plant command: sed -i "s|const abs = path.resolve(target);|const abs = path.resolve(target); return { ok: true, resolved: abs };|" native-host/host.js && npx jest tests/native-host-confine.test.js

## E8 — The cookie jar is readable only by its owner
The jar holds live session cookies; it is written with an owner-only mode, not
the umask default.

- Owner: `npx jest tests/native-host-jars.test.js`
- Owner kind: assert
- Plant: widen the mode to 0o644, so the file becomes group- and world-readable.
- Plant command: sed -i "s/mode: 0o600/mode: 0o644/" native-host/host.js && npx jest tests/native-host-jars.test.js

## E9 — A receipt that names a KID it does not carry is refused, not guessed
Multi-KID services encrypt audio and video under different KIDs; muxing with the
first key regardless writes a file whose audio never decrypts.

- Owner: `python -m pytest hub/tests/test_lane3_widepipe.py -q`
- Owner kind: assert
- Plant: drop the KID match, so the first key is always returned.
- Plant command: sed -i "s/^    if kid in by_kid:/    if True:/" hub/hub/lanes/lane3_widepipe.py && python -m pytest hub/tests/test_lane3_widepipe.py -q

## E10 — An aborted merge leaves no part behind
An aborted transfer wrote bytes already; abort must collect them, or the next
attempt writes beside a corpse and the library lies about what landed.

- Owner: `npx jest tests/native-host-merge-abort.test.js`
- Owner kind: assert
- Plant: empty the abort loop, so the part survives an abort.
- Plant command: sed -i "s|for (const target of \[state.partPath, ...(state.finished ? \[state.output\] : \[\])]) {|for (const target of []) {|" native-host/host.js && npx jest tests/native-host-merge-abort.test.js

## E11 — An SSE ticket is single-use
The stream ticket is a short-lived credential; a replay must be refused, and two
concurrent streams must not both spend it.

- Owner: `python -m pytest hub/tests/test_events_ticket.py -q`
- Owner kind: assert
- Plant: look the ticket up without popping it, so it validates forever.
- Plant command: sed -i "s/exp = _tickets.pop(ticket, None)/exp = _tickets.get(ticket, None)/" hub/hub/app.py && python -m pytest hub/tests/test_events_ticket.py -q

## E12 — A packed extension ships every file its manifest names
A manifest reference to a missing file fails the whole load, not just that
script; the packer's copy list must stay in step with the manifest.

- Owner: `npx jest tests/package-script.test.js`
- Owner kind: assert
- Plant: drop a content-script module from the packer's copy list.
- Plant command: sed -i "/'lib\/host-normalizer.js',/d" scripts/package.mjs && npx jest tests/package-script.test.js

## E13 — The licence fixture refuses a denied session and issues no licence bytes
With `REQUIRE_SESSION=1` the credential boundary is the gate, not the page in
front of it: a missing, unknown or expired session gets 401 and an empty-octet
licence, never a body the client could mistake for a key.

- Owner: `python fixtures/session_gate_check.py`
- Owner kind: assert
- Plant: skip the session check in the POST handler.
- Plant command: sed -i "s/        if problem:/        if False:/" fixtures/licence_fixture.py && python fixtures/session_gate_check.py

## E14 — A merge killed mid-write is swept by the next attempt
The part name carries the owning pid; once that pid is dead the retry must
collect the corpse instead of writing beside it forever.

- Owner: `npx jest tests/native-host-merge-crash.test.js`
- Owner kind: assert
- Plant: skip the orphan sweep.
- Plant command: sed -i "s/  sweepOrphanParts(confined.resolved);//" native-host/host.js && npx jest tests/native-host-merge-crash.test.js

## E15 — Two streams cannot spend one ticket at the same instant
Sequential reuse passes even when the pop is a get; the lock is only proven by
starting both at a barrier.

- Owner: `python -m pytest hub/tests/test_events_ticket.py -q -k concurrent`
- Owner kind: assert
- Plant: swap the atomic pop for a lookup, so both readers succeed.
- Plant command: sed -i "s/exp = _tickets.pop(ticket, None)/exp = _tickets.get(ticket, None)/" hub/hub/app.py && python -m pytest hub/tests/test_events_ticket.py -q -k concurrent


## E16 — No secret value appears in a shipped artifact
The route tests cover the wire; the byproduct is where it leaks — host and hub
logs, exported rows, downloaded metadata, a packed zip.

- Owner: `python scripts/artifact_scan.py`
- Owner kind: assert
- Plant: appendix scan — plant canaries and require the scanner to find them.
- Plant command: python scripts/artifact_scan.py --plant

## E17 — A packed archive has no ambiguous entries
Duplicate names, case collisions, traversal and symlinks install differently
depending on who unzips it; the pack must be unambiguous.

- Owner: `python scripts/zip_audit.py dist/ablierated-media-downloader-tor.zip`
- Owner kind: assert
- Plant: append a traversal entry to the archive, then audit.
- Plant command: python -c "import zipfile;z=zipfile.ZipFile('dist/ablierated-media-downloader-tor.zip','a');z.writestr('../evil.txt','x');z.close()" && python scripts/zip_audit.py dist/ablierated-media-downloader-tor.zip

## E18 — One diagnostic detail is one log line
A newline in a detail used to forge extra records; the escape keeps the break
visible and the boundary intact, and a huge value is clipped with a count.

- Owner: `npx jest tests/native-host-diagnostics.test.js`
- Owner kind: assert
- Plant: log the detail unescaped.
- Plant command: sed -i "s/DIAG_LINE_MAX_CHARS = 4096/DIAG_LINE_MAX_CHARS = 409600/" native-host/host.js && npx jest tests/native-host-diagnostics.test.js

## E19 — Request identity and merge state survive replay
Duplicate request ids each get their own answer, and a replayed commit is
refused rather than silently repeated; a hard link or a case-only name must not
alias the wrong file.

- Owner: `npx jest tests/native-host-identity.test.js`
- Owner kind: assert
- Plant: look the merge state up without deleting it, so commit replays succeed.
- Plant command: sed -i "s/  mergeStates.delete(message.mergeId);//" native-host/host.js && npx jest tests/native-host-identity.test.js

## E20 — Classification walks the container, not the first magic bytes
A valid prefix followed by an error page, a fragment without media, and an
init-only file must each land in a different bucket.

- Owner: `npx jest tests/content-confusion.test.js`
- Owner kind: assert
- Plant: drop the moov/ftyp conclusion.
- Plant command: sed -i "s/  if (sawMoov || sawFtyp) {/  if (false) {/" lib/media-naming.js && npx jest tests/content-confusion.test.js

## E21 — The destructive-looking choice stays distinguishable and focus stays visible
Retry spends bandwidth again and must not read like the routine controls; a
keyboard user must see where they are while a row updates underneath.

- Owner: `npx jest tests/ux-surface-rules.test.js`
- Owner kind: assert
- Plant: rename the focus-visible rule, so the focus ring disappears.
- Plant command: sed -i "s/:focus-visible/:focus/g" hub/hub/ui/console.css && npx jest tests/ux-surface-rules.test.js
## E22 — A receipt whose bytes no longer agree with disk is stale, not trusted
A complete row's checksum is re-checked against the file on disk; a tampered or
deleted file invalidates and re-queues instead of hiding behind a terminal row.

- Owner: `python -m pytest hub/tests/test_receipts.py -q`
- Owner kind: assert
- Plant: trust the receipt unconditionally — the sha256 comparison always passes, so a tampered file stays complete forever.
- Plant command: sed -i "s/return self.disk.sha256_file(path) == checksum/return True/" hub/hub/jobs.py && python -m pytest hub/tests/test_receipts.py -q

## E23 — A download candidate cannot be steered to an origin dressed as the page's host
Media URLs come from page-controlled markup, so a hostile page must not be able
to name the download origin. A candidate whose host impersonates the page's own
host — a `trusted@evil` userinfo trick, a punycode/IDN homograph, or the trusted
name reused as a decoy label with a foreign tail — is refused before it is
queued; an honest off-host CDN (where media legitimately lives) still passes.

- Owner: `python -m pytest native-host/test_bypass.py -q -k "refuses or drops"`
- Owner kind: assert
- Plant: neuter the guard so it blesses every candidate; the impersonating origins ride through and the refusal tests go red.
- Plant command: sed -i "s/    split = urlsplit(candidate or \"\")/    return True/" native-host/bypass.py && python -m pytest native-host/test_bypass.py -q -k "refuses or drops"


## E24 - A page's localStorage tokens are never persisted into siteAuth
localStorage is page-controlled, so a hostile page could seed arbitrary
`auth`/`jwt`/`session` values into the extension's persistent
`siteAuth[origin].tokens` (surviving localStorage.clear() and reload), and a
legitimate SPA's real session was over-captured into extension storage that
nothing ever read. The capture lane is removed: a `saveSiteTokens` message
persists no tokens and creates no origin entry.

- Owner: `npx jest tests/background-functions.test.js -t "F9"`
- Owner kind: assert
- Plant: reintroduce the persist so a page's localStorage tokens land in siteAuth again; the F9 test goes red.
- Plant command: sed -i "s|  // F9: localStorage tokens are page-controlled and had no consumer; dropped.|  if (_sender \&\& _sender.tab \&\& _request.tokens) await saveSiteAuth(new URL(_sender.tab.url).origin, { tokens: _request.tokens });|" lib/msg-auth.js && node scripts/build-background.mjs && npx jest tests/background-functions.test.js -t "F9"

## E25 — A Tor-refused fetch says so in the record
A download that had to leave the Tor exit and go direct is a different privacy
claim from one that stayed on Tor. The matched stderr line is carried into the
retry frame and the terminal record, and the popup renders it.

- Owner: `npx jest tests/native-host-proxy-fallback.test.js -t "names the line"`
- Owner kind: assert
- Plant: drop the provenance from the success record so a direct fetch reports `direct` absent; the owner goes red.
- Plant command: sed -i "s/progress({ state: 'done', success: true, code, files: found, title: lastTitle, ...provenance });/progress({ state: 'done', success: true, code, files: found, title: lastTitle });/" native-host/host.js && npx jest tests/native-host-proxy-fallback.test.js -t "names the line"

## E26 — Cancel kills the process tree, not the wrapper
yt-dlp starts ffmpeg for every merge; killing only yt-dlp leaves the encode
running against the file the user just cancelled.

- Owner: `npx jest tests/native-host-cancel.test.js -t "tree is requested"`
- Owner kind: assert
- Plant: make `killTree` a plain `child.kill()` and return; the grandchild survives and the owner goes red.
- Plant command: sed -i "s/  if (process.platform === 'win32') {/  child.kill(); return;\n  if (process.platform === 'win32') {/" native-host/host.js && npx jest tests/native-host-cancel.test.js -t "tree is requested"

## E27 — A wrong-typed frame is refused before the handler
`Boolean("false")` is true, so a stringly-typed sender used to widen the
boundary. Coercion runs once at frame decode and answers `bad-request` with the
field named.

- Owner: `npx jest tests/native-host-frames.test.js -t "string where urls"`
- Owner kind: assert
- Plant: hand the raw message to the dispatcher, skipping coercion; the refusal becomes an ordinary handler outcome and the owner goes red.
- Plant command: sed -i "s/      const coerced = coerceMessage(message);/      const coerced = { ok: true, message };/" native-host/host.js && npx jest tests/native-host-frames.test.js -t "string where urls"

## E28 — A jar belongs to one job
Two concurrent downloads each own their session jar; one job's teardown must not
delete the other's file.

- Owner: `npx jest tests/native-host-jars.test.js -t "one removal spares"`
- Owner kind: assert
- Plant: make the jar name fixed so the second write lands on the first path; the distinctness assertion goes red.
- Plant command: sed -i "s/ablierated-cookies-\\${process.pid}-\\${crypto.randomBytes(8).toString('hex')}.txt/ablierated-cookies-current.txt/" native-host/host.js && npx jest tests/native-host-jars.test.js -t "one removal spares"
