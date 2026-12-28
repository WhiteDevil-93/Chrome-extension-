# Defense-in-depth map — ablierated-media-downloader

White-team artifact: what we defend, what attacks it, the control that holds,
the proof it holds, and the gap. This is the **defensive** side of the drill.
The only offense in it is a plant reddening its owner — the falsification gate.
Attacker tooling (unblockers, CF-solvers, residential-exit services) is out of
scope: those defeat third-party barriers we *operate within*, they are not
controls we own.

Every **Proof** cell names an `EXPECTATIONS.md` owner (`E<n>`) or an RT fix
(`RT-0xx`). The ledger holds the exact command; a row whose proof goes red is a
regression, not doc drift. A row added here with no Proof cell is a gap by
definition — write the owner first.

## The layers

1. **Perimeter (hub exposure).** Loopback today (`127.0.0.1`), so already
   shielded by being local. If a surface stops being local, borrow
   Cloudflare Access / Tailscale / a WAF rather than hand-building auth.
2. **Native host** (spawned with operator privileges). Confinement, ACLs, jar
   isolation, merge cleanup.
3. **Hub** (jobs, DB, SSE, telemetry). Auth, single-use tickets, host-header
   validation, receipt integrity.
4. **Local filesystem** (download root, `keys/`). DACLs, granted roots, sparse
   parts and the chunk ceiling.
5. **Artifact & exfil** (logs, exports, the packed zip). Canary scans,
   redaction, packaging audit.
6. **Meta.** The falsifiable ledger that proves every row above.

The sites' barriers (Cloudflare, the Aylo TLS gate, Widevine) are environmental
constraints the lanes must handle honestly — surveyed in `PORN_SITE_BARRIERS.md`
and reproduced (at contract level) in the barrier lab. They are not rows here,
because we do not defend them.

## The map

| Asset | Threat | Control | Proof | Gap |
|---|---|---|---|---|
| Download-root files | out-of-root write; roots unset | `confinePath` to `ABLIERATED_HOST_ROOTS`; sender `allowOutside` inert | E7 — `native-host-confine.test.js`; RT-001/002 | — |
| Host scripts (spawned privileged) | a local account rewrites them | owner-only DACLs via `setup-acls.ps1`; post-merge verify | RT-003; `windows-fs.yml`; `-Verify` | git rewrite drops the seal; re-apply is manual |
| `keys/` device credentials | broad read of `.wvd` / private keys | `keys/` DACL; applier covers `keys/` | RT-005; `setup-acls.ps1` | — |
| Cookie jars (live sessions) | shared-temp leak; dead accumulation | profile-local owner-only dir; dead-PID sweep; finally removal | E8 — `native-host-jars.test.js`; RT-007 | POSIX mode observable on Linux only; Windows asserts the source literal |
| Hub cookies (legacy) | plaintext at rest | startup re-seal | RT-006 — `hub/hub/db.py` | — |
| SSE stream | bearer in URL; replay; concurrent spend | single-use tickets; atomic pop | E11/E15 — `test_events_ticket.py`; RT-008 | — |
| Pairing | GET nonce leak | POST-only pairing | RT-009 — `test_auth.py` | — |
| Licence / content keys | denied session gets bytes; licence replay | session-gated fixture (`--require-session`); device `client_id` match | E13 — `session_gate_check.py` | destination trust + credential scoping not enforced (flagged) |
| Completed rows (receipts) | tampered/deleted file hides behind a terminal row | sha256 re-check; stale invalidates and re-queues | E22 — `test_receipts.py`; E9 (KID) — `test_lane3_widepipe.py` | — |
| Merge state | orphan parts; crash corpses; replayed commit | abort cleanup; pid-tagged orphan sweep; idempotent commit | E10 — `merge-abort`; E14 — `merge-crash`; E19 — `native-host-identity.test.js` | — |
| Chunk writes | unbounded index (256 GiB); disk-full as a 500 | sparse parts; index ceiling; ENOSPC → 507 | RT-015/017 — `test_hardening.py` | sparse flag assertable on Windows only (lab step added) |
| Output names | reserved names; overlong-stem path leak | reserved-stem `_` prefix; UTF-16-safe cap; path-free error codes | RT-011/018 — `disk_mutation_gate.py` | — |
| Host matching | suffix / trailing-dot bypass | dotted-domain shared normalization | RT-012/020 — `host-normalizer-corpus.json` | — |
| Diagnostic logs | CRLF injection; one detail spanning lines | CR/LF escaped; one event per line | E18 — `native-host-diagnostics.test.js`; RT-013 | — |
| Hub HTTP surface | Host-header spoof | loopback/test allowlist + token gate | RT-014 — `test_hardening.py` | severity Info — lowest priority |
| Packed extension | a manifest reference to a missing file | packer copy list stays in step with the manifest | E12 — `package-script.test.js` | — |
| Shipped artifacts, logs, exports | credential exfil in byproducts | artifact canary scan; zip audit; redaction | E16 — `artifact_scan.py`; E17 — `zip_audit.py` | hashed evidence bundles kept outside the repo |
| Media classification | first magic bytes mislabel a stream | classification walks the container | E20 — `content-confusion.test.js` | — |
| Test signal honesty | skips hide unexercised defenses | skip manifest; unexpected skips fail CI | item 7 — `skip_audit.py`, `skips.manifest.json` | platform skips still vanish on Ubuntu |
| (meta) every claim | a green suite that owns nothing | falsifiable ledger; a plant reddens its owner | `scripts/expectation_gate.py --plants` in CI | plants are scripted single-line mutations — escalate for harder assurance |

## Gaps & hardening backlog

What is *not* fully held, in priority order:

1. **Licence destination trust + credential scoping.** Flagged in
   `PAID_MEDIA_ACCESS_REPORT.md` as deserving a separate security review and
   "not claimed enforced." The fixture gates the session, but which credentials
   may reach which licence destination is unreviewed. Candidate for a review item.
2. **Web DRM path device identity.** A licence challenge can carry device
   identity (`PAID_MEDIA_ACCESS_REPORT.md` finding 2). The UI now separates
   stored bytes from transmitted identity, but the transmission surface is
   documented, not gated.
3. **ACL survival after a git rewrite.** Checkout/merge/rebase/stash/reset drop
   the explicit DACL; `-Verify` catches it but re-apply is manual. The
   post-merge hook exists and `windows-fs.yml` covers it on Windows — keep both
   green, consider a verify-on-build step.
4. **Platform-specific skips.** ACL and sparse assertions only run on Windows;
   on Ubuntu they skip. The skip manifest (item 7) now accounts for them, but
   the assertions themselves are Windows-only. `windows-fs.yml` carries them.
5. **Live-only barriers.** Real Cloudflare / reCAPTCHA / Widevine L1 cannot be
   lab-replicated; they stay live-probe slots in the `rt-harness`, never faked
   green in a fixture.
6. **The harness clobbers hand-written docs.** A parity baseline re-run deleted
   the Phase 4 acceptance note in `cenc-drm.md` (restored in `d6ad812`); the
   generator does not emit that section. Either the generator owns it or it
   lives outside regenerated files.
7. **Plant escalation.** The gate's plants are scripted single-line mutations.
   For harder assurance, add multi-step mutations or a genuine adversarial pass;
   the meta-control is only as strong as its weakest plant.

## How it stays honest

The map is checkable, not aspirational. `python scripts/expectation_gate.py
--plants` runs every owner against a planted violation in a throwaway worktree;
a control that regresses reddens its row and fails CI. The ledger currently
reports 28/28 owned, satisfied and falsifiable (verified with `python scripts/expectation_gate.py --plants` on 2026-12-27). Add a defense without an owner
and the gate flags it; this document is the index, the ledger is the proof.
