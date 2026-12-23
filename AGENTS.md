# AGENTS.md — ablierated-media-downloader

Read before changing anything in `native-host/`, `hub/` or the build.

## The two shadow rules that are not in the code

1. **`ABLIERATED_HOST_ROOTS` is the boundary.** `confinePath` confines against
   it. Mutating handlers must call it (RT-001: `handleDownload.outputDir`,
   `handleWidevine.device`). With roots unset, mutating actions fail closed and
   reads pass (RT-002) — so a bare `node host.js` with no env can download
   nothing, by design.
2. **The widening is an operator grant, not a message field.** Two environment
   variables, read once at host start and logged: `ABLIERATED_HOST_EXTRA_ROOTS`
   (additional roots, same delimiter as the main list) and
   `ABLIERATED_HOST_ALLOW_OUTSIDE=1` (blunt: any absolute path). The sender-side
   `allowOutside` is inert — `confinePath` ignores it (RT-001 residual closure);
   the extension does not send it and the options toggle no longer exists. The
   refusal message names the remedy. Do not re-add a sender-controlled flag: the
   payload chain needed only one, and a compromised client sets fields.

## ACLs are out of band

`native-host/*.js|py|bat` and `keys/` were world-readable on this share.
`git` does not carry ACLs, so a fresh clone inherits the share default
(Authenticated Users: Modify) and RT-003 silently returns. After cloning, run
the committed script to re-tighten the five native-host files and the shared
host-normalizer module that `host.js` executes:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1          # apply
powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1 -Verify  # re-read, PASS/FAIL
```

Manual equivalent (Git Bash) if npm/PowerShell is unavailable:

```bash
for f in native-host/host.js lib/host-normalizer.js native-host/bypass.py native-host/widevine.py \
         native-host/convert_gif.py native-host/com.ablierated.media_downloader.bat; do
  icacls "$(cygpath -w "$PWD/$f")" /inheritance:r /grant:r "anon3:F" "SYSTEM:F" "Administrators:F"
done
```

Rollback is `/inheritance:e`. `keys/` and `tools/wvdump/out/` (the device-credential dumps) are covered by the applier (RT-005); the
download root is RT-004 and ships in its own window — `setup-acls.ps1`
deliberately does not touch it.

**Any operation that rewrites a file drops its explicit DACL.** git replays by
write-and-rename, and the new inode inherits from the directory, so `checkout`,
`merge`, `rebase`, `stash pop` and `reset` all silently restore
Authenticated Users. Observed on `host.js`, `bypass.py` and the applier itself
after a merge. Run `-Verify` after any of those and re-apply on a failure.

## Line endings: the blob is LF, working-copy CRLF is drift

`.gitattributes` sets `* text=auto eol=lf`, so a tracked text file is stored with
LF and checked out with LF regardless of anyone's `core.autocrlf`. The reason is
not cosmetic and is written in that file: `dist/BUILD_INFO.json` carries a sha256
over the build's inputs, so a CRLF working copy makes `build-consistency` report
a stale `dist` that is exactly as fresh as its commit. Consequences an agent has
to know:

- A working file you open may hold CRLF while its blob holds LF. That is drift,
  not a per-file style, and normalising it is never a change of behaviour.
- **A `git checkout` / `reset` silently flips a working file from CRLF to LF** —
  observed on `hub/hub/ui/console.js` and `index.html` (2211/2211 CRLF before a
  falsifier checkout, 0 after). Do not conclude from `file` output that a tool
  mangled the file.
- The failure to avoid is a whole-file diff from re-writing endings. Check
  `git diff --stat` after any scripted edit: a hunks-sized change is right, a
  2,200-line change means you rewrote every line.
- `*.cmd`, `*.bat` and `*.ps1` are `eol=crlf` on purpose — cmd.exe does not treat
  a label or a `goto` uniformly under LF — so do not "fix" `setup-acls.ps1`.

## Build

`dist/` is generated. After editing `background.js` or anything in `lib/`:

```
node scripts/build-background.mjs   # inline lib/ into background.js
node tor/build.mjs                  # regenerate dist + BUILD_INFO
```

`tests/build-consistency.test.js` compares a digest against
`dist/BUILD_INFO.json` and will fail on a stale tree. Never commit a source
edit without the rebuild.

**Edit `background.js` only OUTSIDE the `// >>> lib/<x>.js … <<<` regions.** Each
region is the inlined copy of its `lib/` module and the build rewrites its whole
span, so a hand edit inside one is silently overwritten on the next
`build-background.mjs` — the fix belongs in `lib/<x>.js`. The build stamp's
digest is the check: if the live worker's `ABLIERATED_BUILD.digest` disagrees
with the stamp in `background.js`, the extension has not been reloaded since the
last build (`scripts/reload-extension.mjs`, then `scripts/sw-probe.mjs`).

`background.js` is over the `max-lines` ceiling by design-adjacent history; if
you need a line and the rule fires, raise the override in `.eslintrc.json` by a
small margin rather than compressing code.

**The two build commands do not refresh the folder the browser loads.** The dev
browsers load `dist/pack/extension` (gitignored), which only `scripts/package.mjs
[--stage-only]` writes; `build-background.mjs` and `tor/build.mjs` refresh
`background.js`, `dist/firefox` and `BUILD_INFO.json`. Measured before RT-PACKSTAGE:
nine staged scripts — `content.js`, `dialog-stub.js`, `popup.js`, `options.js`,
`sidepanel.js` and all four `lib/` entries — still held 2026-12-14 bytes while
`background.js` was days fresh, so a reload re-loaded what was already there. The
BUILD_INFO `sourceDigest` proves the build was stamped, never that the pack was
staged; do not quote it as evidence that a reload picked up a popup change.
`tests/build-consistency.test.js` now fails when a staged runtime file is not the
current bytes (`background.js` is compared by its embedded digest because
`stageFile` comment-strips that one only).

```bash
node scripts/package.mjs --stage-only --allow-dirty   # stage the loadable folder
```

`npm run pack:stage` is the same command and `npm run build` now runs it, because the
release build was the one path that left `dist/firefox` current and `dist/pack` stale.

## Tests

`npm test` and `npx jest <suite>`. Two conventions that will bite:

- Tests that exercise URL validation with **no roots configured** rely on the
  URL and list checks running before confinement — `handleDownload` validates
  targets before any filesystem work, and `allowOutside` in a message is inert
  and no longer helps one.
- `tests/native-host-*.test.js` load `host.js` with `ABLIERATED_HOST_ROOTS` set
  **before** the `require`, because roots are read once at module load. A test
  that needs different roots must `jest.resetModules()` and clear the cache.
- Host-spawning round-trips get `, 15000` on the test. They are process launches
  on a network share; the 5 s default only holds when the suite runs alone.
- `tests/setup-env.js` sets `ABLIERATED_TOOL_VERIFY=0` for the whole run: the
  startup probes spawn yt-dlp and ffmpeg on every host, and ~70 parallel suites
  pay that ~50 times. `tests/native-host-tools.test.js` turns it back on for the
  one test that owns it.

## Host runtime contract

- Frame fields are coerced once at decode (`coerceMessage` in `host.js`). A new
  message field must be added to its string/boolean/array/object table, or it
  arrives untyped. Wrong types get `code: 'bad-request'` with the field named;
  `Boolean("false")` being true is the reason the table exists.
- `resolveTool` returns absolute paths. Startup verifies yt-dlp and ffmpeg by
  running them once and logs `tool-verify`; `native-host/tool-pins.json` holds a
  reference digest that is warn-only, because yt-dlp updates out of band.
- Cancel calls `taskkill /T` (Windows) or the process group (POSIX) — a wrapper
  kill leaves yt-dlp's ffmpeg merge child writing. `runProcess` children are
  registered by requestId so a cancel can reach them.
- `sicryLinks` has a cross-repo ceiling chain: `sicry.py`'s own `SICRY_LINK_CAP`
  (upstream 80 anchors, document order), then the host snippet's
  `ABLIERATED_SICRY_MAX_LINKS` (2000), then the worker's `SICRY_LINK_LIMIT` (2000). The
  smallest wins. Upstream's 80 anchors are the navigation on a card listing — measured
  178 `/video/` links in the page, 7 inside the first 80 anchors — so the host sets
  `SICRY_LINK_CAP=0` (all anchors; `links[:0]` is empty, that is the trap) in the child
  env. It is set there rather than in `sicry.py` because sicry reads it at import.
  `tools/sicry-probe.mjs` prints `linkCap` so the chain is visible from one command.
- A download that leaves the Tor exit keeps `direct` and the matched stderr line
  on its retry and terminal records; the popup shows it. Never drop that field
  when editing `finish()`.
- Faphouse previews are not full videos: `/preview/` and `/heat-preview/` assets
  measured 15.125 s heat previews and about 39 s trailers, while the player's
  HLS streams measured 603–1518 s. Keep manifests through `reHarvestFromOwningTab`
  and pass the manifest URL to yt-dlp during HLS escalation; the page extractor
  otherwise chooses the trailer. `previewOwnerUrl` recognizes both preview forms.
- The Gecko/Tor build has no native host by design. `startYtDlpDownload` must refuse
  explicitly with the native-tools-disabled message instead of posting to a dead
  port; use the internal HLS lane there. `checkTorSocks` proves a SOCKS5 greeting
  and CONNECT, not just an open TCP port, so a dead listener cannot win the scan.
- `recoverPendingDownloads` must not re-enqueue a fresh `downloading` row while it
  is merging/finalizing. Only rows older than `STALE_INDEX_ENTRY_MS` are recovered;
  otherwise popup active-list reads start a second writer and produce a false
  `duplicate-content` skip over a valid file.

## The hub database

`hub/hub.db` is **WAL** mode (`PRAGMA journal_mode` → `wal`), and the running hub
keeps its recent commits in `hub.db-wal` — measured 2026-12-16, a 4.37 MB WAL
against a 3.11 MB main file. Consequences:

- Read the live DB as `sqlite3.connect("file:hub.db?mode=ro", uri=True)`.
  `uri=True` is mandatory or `mode=ro` is treated as a filename.
- A bare `cp hub.db snapshot.db` silently reads **stale** — it misses whatever is
  still in the WAL. Take a snapshot with the backup API (`src.backup(dst)`), or
  copy `hub.db`, `hub.db-wal` and `hub.db-shm` together. This was measured, not
  assumed: a `cp` snapshot reported 41 expired rows where the live table held 45.
- `items.created_at` is second-resolution TEXT in `%Y-%m-%dT%H:%M:%SZ` UTC
  (`protocol.utc_now_iso`). A `since`-style boot filter is a **string** comparison
  and only holds while both sides keep that shape (RT-BUILDTAG, hub/app.py
  `BOOT_AT`).
- Any count on the status screen outlives the build that prints it. `startedAt`
  and `durationMs` are written by one worker path and are present on exactly the
  same rows, so either witnesses a run and their joint absence proves nothing
  (RT-DEADTOLL). Quote the denominator (`hub status` prints it) before calling a
  missing field a defect.

### The corpus as measured, 2026-12-16

Several numbers were carried around as table facts and turned out to be build age
or an older table. These all come from one `src.backup()` snapshot of the live
database, so they belong together and expire together:

- `items` **650** rows — 467 complete, 71 failed, 67 cancelled, 45 expired.
  Read these as a dated snapshot, never as current: the same table held **656**
  rows the same evening, which is why a comment that quotes a count without a
  date is a defect and not a shortcut.
  `jobs` **638** (a job can hold more than one item), `lane_outcomes` **31**,
  plus `attempts`, `ledger`, `plans`, `config`, `schema_version`.
- **0** complete rows lack a `checksum` — 467 of 467 carry it. The "254 finished
  without integrity proof" figure was `713 − 459` against an older, larger table
  and was always a ROW count, not a file count. The invariant is pinned in code
  already (`tests/test_done_total.py:49`, `tests/test_chunks.py:105,309`), so the
  gap is closed and only re-opens if a writer stops stamping.
- The widepipe cohort is **129** routed rows (`lane='widepipe'`), of which **64**
  carry `route='engine'`; the 64 is the stamped subset, not the cohort, and
  quoting it as the cohort was the same error as calling it 9 % of the corpus.
  It is NOT a failure cohort: `engine-missing`
  under `cancelled` ×61 and under `complete` ×3, with three further
  `engine-failed` × `failed`. Zero `engine-missing` rows failed. With
  `widepipe.enabled:false` and `engines:{}` the routing has cost no downloads, so
  the DRM decision is not being paid for in failures — the opposite of how it was
  framed when it was called "9 % of the corpus failing".
- `items.proxy` was a **client** claim, not the hub's route: NULL in 650 of 650
  while `items.route` carried the hop on 114. RT-PROXYCOL now decides the hop at
  enqueue (`JobManager._effective_proxy`), mirroring `_proxies_for` in
  `lane2_direct.py` and reading the **environment** — `hub/__main__` copies
  `socks_proxy`/`hidden_pull` out of config.json, so a launcher that reaches
  `hub.app:app` without `__main__` silently keeps the old placement with nothing
  in the boot log to say so. Consequence, and it is still the operator's blessing
  to give: with hidden pull on, every new item lands under
  `A:\Downloads\Ablierated\Tor`. Nothing already downloaded was moved, and no
  row was backfilled.
- `hub status` on the running instance prints `expiry 45 dead link(s)`; the same
  table read under HEAD code reports `dead=56, expired=45, filedElsewhere=11,
  unwitnessed=11`. The difference is the build, not the data (RT-DEADTOLL).

### Asking a hub that is older than the code

`/{path}` is registered with **OPTIONS only** (the preflight catch-all), so a GET
or POST to a path the running build does not have answers **405 Method Not
Allowed, not 404**. Any tool that decides "this hub is older" from a 404 will
silently decide the opposite. `hub.cli` already treats 405 as an absent route —
`hub throughput` on the running instance prints `this hub has no /api/throughput
- restart it onto the current build` — so the rule is: an unrecognised `/api/*`
is an old hub, not a bad verb.

Measured on the running instance 2026-12-16 (`/openapi.json`, 34 paths), because
"the live hub is an old build" was being repeated as a blanket claim while the
truth is per-surface: it already answers `/api/summary` **with `routes` and
`routeAudit`** (only `offered` is missing), `/health` with `instance`, `port`,
`uptime`, `bootlog`, `egress`, `retention`, plus `/api/jobs`, `/api/bootlog`,
`/lane-stats`, `/attempts`, `/item`, `/link-peek`, `/next`, `/pages`, `/plans*`,
`/sites`, `/events-ticket`. It does NOT answer `/api/lanes`, `/api/throughput`,
`/api/names`, `/api/names/fix`, `/api/probe`, or GET `/api/attempts` — so the
restart buys Host rates, the Probe button and the names audit, and it does not
buy the Wire panel's Hops or Coverage lines, which already render.

## Engagement harness

`scripts/browser_harness.mjs` (npm run harness:browser) starts Chromium over CDP,
loads `dist/pack`, proves the worker and content script, then drives the popup and
requires a real `chrome.downloads` entry. Two facts it depends on: the extension id
is derived from `manifest.key`, never the path-derived id the worker target
reports; and Playwright's own launch replaces `--disable-features`, so a Playwright
probe must own its command line. `scripts/fuzz_lab.mjs` is the corpus runner
(control per lane, JSONL), `scripts/replay_repros.mjs` replays numbered repros
after a fix, `scripts/static_audit.ps1` writes to ignored `scripts/sast/`.
Chromium leaves processes behind — filter on `ms-playwright`, not every chrome.exe.

Outside the repo at `A:\rt-harness`: `snapshot.sh` (restore-on-exit net),
`PROBE_TEMPLATE.md` (the contract probes must follow), `findings.md` (the
report), `evidence/` (read-only, hashed). Evidence bundles elsewhere are
read-only by `chmod`; `chmod -R u+w` before deleting one.

`node host.js` reads stdin as length-prefixed JSON frames — 4-byte little-endian
length, then the body. That is the only way to drive it without a browser.

## Tor is a dependency the repo now owns

The hub dials `socks_proxy` from `hub/config.json` (`127.0.0.1:9055`). Until
2026-12-16 that port belonged to another project:
`A:\GoonVault\bin\tor\tor.exe --SocksPort 9055 --DataDirectory A:\GoonVault\tor_data`,
with two more `tor.exe` alive at the same time - choco's 0.4.9.17 on 9050, and
Tor Browser's own 0.4.9.18 on 9150 started with `DisableNetwork 1`. Three
daemons, none of them this repo's, so "is Tor up?" had three answers. Move
GoonVault and lane2 falls back, stamps `home`, and the console reports a
direct line nobody chose.

The Tor expert bundle (16.0.4 -> `Tor version 0.4.9.18`, static, no DLLs) is
vendored under `vendor/tor`, and `scripts/tor-daemon.mjs` is the whole contract:

```bash
node scripts/tor-daemon.mjs status            # what is on the port, and whose it is
node scripts/tor-daemon.mjs start [--port N]  # refuses to double up on a live port
node scripts/tor-daemon.mjs stop
```

- **Never kill a Tor you did not start.** `start` refuses when the port already
  listens and the pid file is not ours. It does not "helpfully" launch a second
  daemon: a second daemon on a second port is a second circuit nobody asked for.
- **Do not pass the bundle's `torrc-defaults`.** It is the Tor Browser file - its
  `ClientTransportPlugin` lines exec `TorBrowser\Tor\PluggableTransports\lyrebird.exe`,
  a path this layout does not have (transports sit in `tor/pluggable_transports/`).
  The daemon takes explicit flags instead.
- `SocksPort` is written `127.0.0.1:<port>`, never a bare port: explicit loopback
  is what keeps a SOCKS socket off the LAN when somebody else edits a torrc.
- Geoip files are the bundle's own (`vendor/tor/data/geoip{,6}`) passed by
  absolute path, so the daemon does not care which cwd launched it.
- `vendor/*` is untracked; `vendor/SHA256SUMS` is tracked. The installers in
  `vendor/installers/` are **staged, not installed**: an MSI changes machine state,
  and the hub is a SOCKS client today, not a hidden service, so
  `OnionShare-win64-2.7.3.msi` has no code path here.
- Supply chain, measured: the expert bundle verifies - `GOODSIG`/`VALIDSIG` from
  `316C1FACD62D07D9` "Tor Browser Developers", signed 2026-12-08, key expired in
  the local trust db. The 64-bit portable browser exe arrived **unsigned**: the
  `.asc` on disk is for the `i686` build, which was never downloaded (`BADSIG`
  against the 64-bit file). Checksums live in `vendor/SHA256SUMS`.
- Tests: `tests/tor-daemon.test.js`. It imports the module inside a spawned node,
  the same convention as `tests/build-consistency.test.js`, because jest runs in a
  VM without `--experimental-vm-modules` and a dynamic import throws there.
