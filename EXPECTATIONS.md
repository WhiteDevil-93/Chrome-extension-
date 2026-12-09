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