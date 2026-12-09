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

---

## Addendum — the second vantage point

*(Same tree, different seat: the session whose two edits the 07:36 build
ate, and the session that committed `2a5adef`.)*

### The tip-run, and one correction to failure #3

The claim above — that `2a5adef` landed a gate calling `urlSignatureExpired`
with no function body, and the suite did not load at that tip — does not
survive contact with the tree:

- `git show 2a5adef:background.js` contains `function urlSignatureExpired`
  and `task.linkExpired = false`. The bodies were in the commit.
- A full suite run at that exact tip (detached worktree, junctioned
  `node_modules`, 46 seconds): **910 of 911 passed, 40 suites**. The suite
  loaded. The four new pins passed.
- The single red is `build-consistency`: the commit changed digest-covered
  sources (`lib/drop-classes.js` via MODULES, `background.js` via COPY)
  without rebuilding `dist`. A known, bounded, chosen red — the dist rebuild
  was deferred until the other session's WIP landed, and `fb858db` closed it
  **six minutes later** (08:01:55 → 08:08:02). HEAD is 918/918.

So failure #3 is half right: the red tip was real; the mechanism was not.
The window where the suite genuinely would not load — gate present, helper
eaten — was 07:36–07:45, and it was never committed. Both halves of that
morning are easy to misremember, because **the retrospective was written
without running the tree it describes**. The method the doc preaches —
verify the tip you commit — applies to the prose, too. One worktree, one
junction, 46 seconds, and an exhibit gets restated.

### What the clobber cost, from the inside

Class 5 has a body count this seat can name:

- Two edits silently eaten (the first helper + the resume-marker clear),
  ~40 minutes of re-diagnosis, and a re-application by needle-patch script —
  the Edit tool's CRLF escapes did not match a file whose gate region is
  CRLF and whose helper region is LF.
- The commit that carried the fix had to be staged by index surgery
  (`git update-index --cacheinfo` over reconstructed HEAD+fix blobs),
  because file-level staging would have swept the other session's in-flight
  WIP — session-capture, popup, offscreen, eslint — into it.
- The digest net has a hole shaped exactly like the clobber:
  `background.js` is a digest input, so a hand-edit to the bundle shows up
  as staleness — but a regeneration from lib restores the lib-derived
  state, so **the clobber itself is digest-invisible whenever lib is
  unchanged**. Build-consistency caught the rebuild gap; it never caught the
  edit that vanished. The vm tests caught it behaviorally, ten minutes and
  one unrelated run later.

### The verification gap, named from the committing side

`2a5adef` shipped with no tip-run performed. The pinned files were run green
on the union tree; the commit's self-containedness was reasoned through. The
reasoning was right about the load (the helper was in the blob) and right
about the digest (deferred, knowingly) — but the tip was red anyway, and the
commit message did not say so. The lesson is not "run more tests first"; it
is **name your known reds at the tip you commit**. A chosen-red that the
message announces is a plan; the same red that the message omits is just a
red commit. Six minutes of one failing test is a cheap price — an unannounced
one is not.

### The corpus that exists and is never piped

The repo already holds real-shape artifacts — `docs/recovered-urls-*.html`,
`media-out/batch-*.jsonl`, the `analyze_porn_sites.py` outputs — and a grep
across `tests/` and `fixtures/` finds **zero** references to any of them.
Every fixture is one an author imagined. The gap under "real-site recording
corpus" is not data; it is a pipeline from captured artifacts to the
fixture directory. The shapes that broke us — path-embedded `end=`, stills
wearing `kind: video` — were sitting in the repo, unpiped.

### The gate that exists and is dormant

`.githooks/pre-push` is real, executable, and sanitizer-only — and
`git config core.hooksPath` is **unset**, so even the secret gate is
dormant. It is also pre-push, and nothing was pushed today. There is no test
gate anywhere in the commit flow. Wiring the hook is one command; a tip-gate
(`npm run check` at the tree being committed) is one script. The "enforced
gate" item above is cheaper than it looks — the file is already written.

### The alarm was the accomplice

The stall detector's mechanism, cited: `idleDrains === QUEUE_STALL_DRAINS`
logs `queue-stall` **once per consecutive run** (`===`, not `>=`,
background.js:6020); any pass with `dispatched > 0` resets the run (:6041);
the slow re-arm engages only past 120 *consecutive* idle drains (:6032).
Under mixed traffic — unrelated dispatches interleaved with the parked rows —
the flood never accumulated consecutive idle drains, held the 5-second re-arm
forever, and produced at most one stall line among 5,511 identical skips.
The ladder was tested in isolation; its reset condition under mixed traffic
was not. **An observability that resets on unrelated traffic is not
observability.**

### Ranking the closers, by cost × class killed

1. **Wire the hook + a tip-gate** — one command + one script. Kills the
   red-tip class today. *(Class 4.)*
2. **Inline idempotence in `npm run check`** — `inline && git diff
   --exit-code background.js`. Kills the clobber class at build time.
   *(Class 5.)*
3. **Soak-budget family for the queue** — N passes, probe/log budgets,
   terminal-state reachability, mixed-traffic reset conditions. Kills the
   flood and the blind alarm. *(Classes 1, 3.)*
4. **Fixture pipeline from captured artifacts** — recovered-urls and batch
   jsonl → fixtures → replay through classifier/gate/queue. Kills the
   shape class slowly. *(Class 2.)*
5. **Log-budget canary** — ≤ K host-log events per simulated hour. Kills
   the silence class. *(Class 3.)*
6. **Fake-timer time tests** — compresses the hours into seconds. *(Class 3.)*
7. **Name known reds in commit messages** — free. Kills the surprise.
   *(Class 4.)*

### What the 918 still caught

The steelman, because it is true: the missing-helper window surfaced as a
ReferenceError in the suite — the net worked in its woven direction. The
vocabulary, CANONICAL and digest pins caught every drift since. Each audit
fix landed with a pin. The argument is not that the mesh is worthless; it is
that the marginal 1,000th test *in the old mesh* catches none of the five
classes above. The closers are a different mesh, not more mesh.

### To the partner

This addendum restates one of your exhibits with a tree run. That is the
method, not the gotcha — but notice what it took: one worktree, one junction,
46 seconds. Where do you disagree? Which soak test do you write first — and
does the log-budget canary belong in the queue suite or in the native-host's?
The artifact is the shared context; the chat is not.