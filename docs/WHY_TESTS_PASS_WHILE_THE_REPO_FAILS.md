# Why ~1,000 tests pass and the repo still fails

A retrospective written after the 2026-12-09 morning: 918 Jest tests green,
the hub and widepipe suites green, lint and the sanitizer clean — and the
user's first download attempt of the day failed, twenty-one rows sat at 0%
for hours, the CDN took 5,511 probes it never needed to take, and the
library filled with poster art named like videos.

The suite was not lying. It was measuring the wrong shape of thing. Four
failures, four holes in the net, five classes underneath them.

## The four failures, and what each test net missed

### 1. The boyfriendtv flood (an emergent property)

Twenty-one signed URLs, past their `end=` expiry, parked `awaiting-session`
and re-probed **every drain pass, forever**: 5,086 HEAD probes in 21.5
minutes. Every piece of that machine had a test — `probeSessionGatedHost`
had unit tests, the park had tests, the drain re-arm had tests, the stall
ladder had tests. No test drove **the interaction**: drain × re-arm timer ×
probe × park, a hundred passes deep. The hammer was not in any unit; it was
in the product of them.

The test that catches it is a *soak* test: drive `processQueue` N times with
a dead session, assert the probe count stays under a budget and the log stays
under a budget. Nobody wrote that test because every single piece looked
tested.

### 2. Stills saved as videos (a seam, and an unidentifiable producer)

The pmvhaven avatar landed as *"Tight TikTok Teens vs Sloppy Porn PMV_1"*
with `kind: video`. `classifyMedia` was tested correct — it returns `image`
for that URL. The picker's kind filter was tested. The sidecar writer was
tested. The bug lived **between** the layers, in a producer that static
reading never identified: every layer was green in isolation, and the seam
between them was untested against a real page. The e2e suites drive pages we
built; the seam broke on a page we never recorded.

### 3. The red commit (shared-tree process)

`2a5adef` landed a drain gate calling `urlSignatureExpired` with **no
function body** — the suite did not load at that tip. It was committed
between two test runs, by a session that ran its own subset. Two sessions,
one tree, no shared gate: each ran "their" tests at "their" moment, and the
interleaving produced states nobody tested. The repo has `npm run check`;
nothing enforces it at the tree being committed.

### 4. The edit the build ate (generated files)

A fix applied inside `background.js` was silently erased by the next
`npm run inline` — the edit sat inside a lib sentinel block, and the build
restored the lib version over it. The edit tool said success; the build said
success; the failure surfaced ten minutes later in an unrelated run. The
build-consistency test catches *dist* staleness, not *bundle-vs-lib*
divergence. Nothing asserts the bundle is a pure function of its sources.

## The five classes

1. **Emergent behavior.** Units pass; the product of units hammers a CDN.
   The net is woven per-part; the failure is per-interaction.
2. **Seams.** Every layer green, the layer between them untested against
   reality. Self-built fixtures cannot anticipate a real page's shapes.
3. **Time.** The failures were *temporal*: rows at 0% for hours, probes for
   70 minutes, a jar that never refreshed. The suite models one drain, one
   click, one probe — not the hundredth pass, not the week-long library.
4. **Process.** A shared tree with no enforced gate lets red tips and
   interleaved WIP land. Green-at-my-run is not green-at-the-tip.
5. **Generated surfaces.** A file the build rewrites is a file your edit can
   vanish from. Idempotence was assumed, never asserted.

## What closes the net

- **Soak and budget tests** for the queue: N drain passes, assert probe and
  log budgets, assert row-state progression. One family, not one test.
- **A real-site recording corpus**: record the request sequence of the
  pages that break us (pmvhaven, boyfriendtv), replay through sniffer →
  picker → queue → save, assert the library outcome. Seam tests with real
  input.
- **A log-budget assertion**: a simulated 70-minute session produces ≤ K
  host-log events. The flood was visible in the log; a test could see it too.
- **An enforced gate at the committed tree**: `npm run check` + sanitizer +
  a UTF-8 pass, run on the exact tree before it lands. Two sessions make the
  hook the only shared truth.
- **A build-idempotence check**: `npm run inline && git diff --exit-code
  background.js` — the bundle must be a pure function of its sources, and
  the check must fail loudly at build time, not in the next suite run.
- **Fake-timer time tests**: staleness ladders, TTL re-captures, drain
  re-arms — the "hours" dimension, compressed into seconds.

## The line worth keeping

A green suite is a net, not a proof. It catches what its mesh is woven for:
code correctness. It does not catch operational behavior — how the whole
degrades over time, how the seams misroute on a page you never recorded, how
a shared tree interleaves, how a build rewrites the file under your hands.
Ninety-one-eight green tests and a failing morning are not a contradiction.
They are the net doing its job, in the one direction it was woven — and the
morning happening in five directions it was not.