# RT findings index

The engagement record and hashed evidence live outside the repository at
`A:\rt-harness\findings.md` and `A:\rt-harness\evidence\`. Evidence bundles may
contain credentials; do not copy them into this repository. Dispositions below
describe the current source and the report's recorded verification, not a fresh
live-site engagement.

| ID | Severity | Area | Disposition | Pointer |
|---|---|---|---|---|
| RT-001 | Critical | Out-of-root native-host writes | Fixed; mutating handlers confine paths, sender `allowOutside` is inert, operator grants are environment-only | `native-host/host.js`, `tests/native-host-confine.test.js` |
| RT-002 | High | Writes with roots unset | Fixed; writes fail closed, reads remain available | `native-host/host.js`, `tests/native-host-confine.test.js` |
| RT-003 | High | Native-host DACLs | Applier and verifier shipped; post-merge verification added | `setup-acls.ps1`, `.githooks/post-merge` |
| RT-004 | Medium | Download-root DACL | Verified tightened in the engagement; operator-owned local state | `A:\rt-harness\findings.md` V6 |
| RT-005 | Medium | `keys/` DACL | Applier covers `keys/`; local verification passes | `setup-acls.ps1` |
| RT-006 | Medium | Legacy plaintext hub cookies | Startup re-seal shipped and verified | `hub/hub/db.py`, findings V8 |
| RT-007 | Medium | Cookie jars in shared temp | Profile-local tight directory, dead-PID sweep and finally removal shipped | `native-host/host.js`, `tests/native-host-jars.test.js` |
| RT-008 | Medium | SSE bearer in URL | Single-use tickets shipped; `?token=` retained with a successful-use counter at `/health` | `hub/hub/app.py`, `hub/tests/test_events_ticket.py` |
| RT-009 | Low | GET pair nonce | Fixed; pairing is POST-only | `hub/hub/app.py`, `hub/tests/test_auth.py` |
| RT-010 | Low | Unknown pause/resume rows | Fixed; unknown rows return 404, terminal rows 409 | `hub/tests/test_hardening.py` |
| RT-011 | Medium | Windows reserved output names | Fixed; reserved extensionless stems gain `_`; mutation-proven | `hub/hub/disk.py`, `scripts/disk_mutation_gate.py` |
| RT-012 | Low | Host suffix matching | Fixed; dotted-domain matching with shared normalization | `native-host/bypass.py`, `lib/host-normalizer.js` |
| RT-013 | Low | Diagnostic log CRLF injection | Fixed; CR/LF escaped, one event per line | `native-host/host.js` |
| RT-014 | Info | Hub Host-header validation | Fixed; loopback/test allowlist with token gate intact | `hub/hub/app.py` |
| RT-015 | Info | Unbounded chunk index | Fixed; sparse parts, index ceiling, disk-full mapping | `hub/hub/app.py`, `hub/hub/disk.py` |
| RT-016 | Low | Artifact vs postprocess exit | Fixed; warning persists in the record and renders on the completed row | `background.js`, `popup.js`, findings V16 |
| RT-017 | Medium | Oversize chunk reset | Fixed; bounded drain, readable 413 and close | `hub/hub/app.py`, `hub/tests/test_hardening.py` |
| RT-018 | Low | Overlong output stem/path leak | Fixed; UTF-16-safe stem cap and path-free name/disk error codes | `hub/hub/disk.py`, `hub/hub/app.py`, findings RT-018 |
| RT-019 | Low | Cookie semicolon splitting | Fixed at jar source with quote-aware parsing and consumer tests | `native-host/host.js`, `tests/native-host-functions.test.js` |
| RT-020 | Low | Trailing-dot host mismatch | Fixed; shared JS/Python corpus and hub host keys | `fixtures/host-normalizer-corpus.json`, `hub/hub/hostnames.py` |
| RT-021 | Unassigned | Jest open-handle/crash class | Fixed test harness teardown; VM timers are unreferenced, isolated suite exits cleanly, and full build has no worker warning | `tests/crawl-cards-tabs.test.js` |

Run `powershell -NoProfile -ExecutionPolicy Bypass -File setup-acls.ps1 -Verify`
after clone, merge, rebase, stash application, or any operation that rewrites the
protected files.
