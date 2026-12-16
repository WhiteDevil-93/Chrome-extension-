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
  `jobs` **638** (a job can hold more than one item), `lane_outcomes` **31**,
  plus `attempts`, `ledger`, `plans`, `config`, `schema_version`.
- **0** complete rows lack a `checksum` — 467 of 467 carry it. The "254 finished
  without integrity proof" figure was `713 − 459` against an older, larger table
  and was always a ROW count, not a file count. The invariant is pinned in code
  already (`tests/test_done_total.py:49`, `tests/test_chunks.py:105,309`), so the
  gap is closed and only re-opens if a writer stops stamping.
- The widepipe cohort is **64** rows and is NOT a failure cohort: `engine-missing`
  under `cancelled` ×61 and under `complete` ×3, with three further
  `engine-failed` × `failed`. Zero `engine-missing` rows failed. With
  `widepipe.enabled:false` and `engines:{}` the routing has cost no downloads, so
  the DRM decision is not being paid for in failures — the opposite of how it was
  framed when it was called "9 % of the corpus failing".
- `hub status` on the running instance prints `expiry 45 dead link(s)`; the same
  table read under HEAD code reports `dead=56, expired=45, filedElsewhere=11,
  unwitnessed=11`. The difference is the build, not the data (RT-DEADTOLL).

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
