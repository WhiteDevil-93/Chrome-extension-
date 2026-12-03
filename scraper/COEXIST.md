# Coexisting: `scraper/` and `widepipe/`

Two packages in one repo, one direction of dependency, one place where they
touch. This is the note both sides work from, so that neither one discovers the
boundary by breaking it.

## What each one is

`widepipe/` is the acquisition pipeline and the guardrail layer: the target
allowlist and its refusal vocabulary, log redaction, a transport that confines
redirects to the allowlist, and the manifest dialect its own parser accepts. It
has no dependencies at all (`widepipe/pyproject.toml`: `dependencies = []`).

`scraper/` is discovery: FIND (detectors), DIG (pagination, scroll, link graph,
sitemaps and the archive), SWEEP (enumeration), and the session plumbing that
lets a finding be described under the session it was found with. It depends on
`widepipe>=0.2` and it does not acquire.

## The dependency points one way

Nothing in `widepipe/` imports `scraper`. If that ever stops being true, the
pipeline has grown a discovery lane and the tests will not tell you — only the
next person reading an import graph will.

The whole contact surface is `scraper/scraper/toolkit.py`. Every other scraper
module imports widepipe names from there, which buys two things: one vocabulary
for "refused" across the repo (`TargetDenied`, `RedirectRefused`,
`TransportError`, `GuardrailError` all come from widepipe and are re-raised
unchanged), and a named contract — `REQUIRED_NAMES` — so an absent or older
widepipe surfaces as one classified `ToolkitMissing` that lists the missing
name, instead of a `ModuleNotFoundError` leaking out of whichever module happened
to be imported first. That failure is deliberately fatal: a discovery run with no
allowlist must not proceed.

## Who owns what

| Concern | Owner | Notes |
| --- | --- | --- |
| Allowlist, `[[dev]]` opt-in, deny list | widepipe | `scraper.core.targets` re-exports `guard`/`visible`; it does not hold a copy |
| Log redaction (query strings, secrets) | widepipe | the scraper's logbook routes every URL-shaped value through it |
| Outbound transport, redirect confinement | widepipe | `toolkit.confined_request`, `toolkit.redirect_allower` |
| Manifest text and its parser | widepipe | `parse_manifest` is the acceptance test for what the writer emits |
| Budgets, robots, run state, halt ledger | scraper | `scraper/core/` — pipeline budgets and crawler budgets are different things |
| Session import (cookies, storage state) | scraper | `session/bank.py`, with `browser_cookie3` behind an import seam that fails closed |
| Browsers, `curl_cffi`, Playwright | operator | named in the docs, never imported by either package |

## The handoff, and what it must not launder

Discovery ends at a pair of artifacts (`scraper/output/manifest_writer.py`): a
manifest in widepipe's own HLS or MPD dialect — a JSON envelope would parse as
`kind="unknown"` and come back silently empty — and a sidecar carrying the
acquisition metadata that has no HLS element.

Two rules make that trustworthy rather than merely convenient. Every URL is
allowlist-guarded **at emit time**, so a manifest naming a host outside the list
cannot be produced: the handoff cannot be used to walk a URL past the allowlist
after the fact. And the sidecar records `"session": <hint>` instead of copying
credential headers into a file, because a discovery run's output is a durable
artifact that gets shipped to the hub, and an artifact whose contents would be a
liability if it leaked is the wrong shape.

## Install continuity

widepipe is not resolvable from an index; it is the sibling checkout:

```
pip install -e ../widepipe
pip install -e .
```

`scraper doctor` prints which toolkit the seam actually bound and its version,
so "installed the wrong widepipe" is a sentence the tool can say out loud rather
than a mystery about why scope behaves strangely.

## Test boundaries

Scraper tests never touch a third-party host. Every request in the suite goes to
the loopback fixture servers in `scraper/tests/_servers.py`, and the allowlist
under test comes from `scraper.testing.make_targets`. A non-loopback dev host in
a test additionally needs the private opt-in flag (`SCRAPER_TEST_DEV_OPTIN=1`),
which is what makes "this test would be refused in production" visible in the
test's own fixture list rather than assumed.

Each project keeps its own `conftest.py`; two files claiming the module name
`conftest` collide in `sys.modules` on a run from the repo root, so scraper test
helpers are imported by package name (`from scraper.testing import ...`), never
by bare `conftest`.

## Where a widepipe change should show up first

In the scraper tests. Because the seam is one module and the contract is named,
a widepipe change that alters refusal vocabulary, redaction, confinement, or the
manifest dialect should turn a scraper test red before it turns a production run
odd. If it does not, the scraper is not testing the contract it claims to be
wired to, and that is the bug to fix first.
