# Integration: extension surfaces, widepipe, hub link, packaging

Each group below ships with automated coverage in the named test files; the
checklists are the manual pass that automation cannot do (real Chrome, real
menus). Anything without a checked box in this file is untested, stated as
untested.

## Group 1 — browser surfaces

Automated: `tests/browser-surface.test.js` (menu construction and payloads,
shortcut effects, omnibox suggestions/enter, notification gates, manifest keys).

Manual smoke, one Chrome profile, extension loaded unpacked:

- [ ] Right-click a `<video>` → all three items appear; "Download with Ablierated" queues the video and the queue shows one row.
- [ ] Right-click a media link → the link URL is what queues, not the page.
- [ ] Select a media URL on a page → the selection wins over the element under the cursor.
- [ ] Right-click a page ("Download related videos") → the related crawl runs (or reports "none found").
- [ ] "Send to widepipe" → the side panel opens and shows the target URL hint.
- [ ] Popup footer → **Panel** opens the side panel, and the panel survives navigating the page.
- [ ] Panel rows: pause/resume/cancel a running download; the row updates.
- [ ] Omnibox: type `amd`, a page URL, and space → suggestions list media found; Enter queues the top one.
- [ ] Shortcuts: Alt+Shift+S toggles the sniffer setting; Alt+Shift+D queues the best media in the tab; Alt+Shift+P pauses running work and, pressed again, resumes it.
- [ ] Finish a download with the popup closed → one system notification naming the file; repeat with the popup open → no notification.
- [ ] Set the notification setting off in Options → no notification even with the popup closed.
- [ ] A failing download (e.g. block its host) → failure notification with the error.

## Group 2 — widepipe as an extension action

Automated: `tests/widepipe-action.test.js`.

Manual smoke:

- [ ] On a loopback fixture page with the fixture in `widepipe/targets.toml`, the panel shows **Secure acquire**; on an unlisted site it is absent.
- [ ] Secure acquire against the fixture completes and the library row is marked as a pipe acquisition (distinct icon), not a browser download.
- [ ] Missing device path → classified "no device configured" error, not a crash.

## Group 3 — hub-mediated deep link

Automated: hub suite (`hub/tests`), `tests/deep-link.test.js`.

Manual smoke:

- [ ] `web+amd://acquire?url=<manifest>` from outside Chrome opens the panel pre-filled (the bare `amd` scheme is not trustworthy; `web+` is the trustworthy prefix).
- [ ] `/link-peek` preview shows target names and does not enqueue; a refresh changes nothing until committed.
- [ ] Committing enqueues through `/enqueue` with the existing token.

## Group 4 — packaging & install continuity

Automated: `tests/package-script.test.js`.

Manual smoke:

- [ ] `node scripts/package.mjs` from a clean tree produces the packed CRX and the registration script; from a dirty tree it refuses and says `dirty=yes` (refusal demonstrated 2026-12-02).
- [ ] The printed id equals the manifest key's derived id (`gofecpmebnbiioellhdpnfggeedmobgg`).
- [ ] Fresh profile: run the registration script, start Chrome with the CRX, host answers `ping`.
- [ ] Load order is as printed: `dist/register-host.cmd` first, CRX second. The host manifest names the extension id; loading in the other order leaves `nativeMessaging` disconnected until a reload.
- [ ] Unchanged version → one reload on install, no loop (marker rule).

Verified 2026-12-06: the private half of `manifest.key` was recovered from
`A:\HypnoForge\logs\ablierated_host_test\extension-key.pem` (its SPKI matches
`manifest.key` and derives `gofecpmebnbiioellhdpnfggeedmobgg`) and lives at
`keys/extension-key.pem` (gitignored). **The key is the id** — lose it and every
rebuild registers as a different extension. Two pack paths, chosen by that file:
with a matching pem the script signs a CRX; without it (or a mismatched one, which
it refuses) it stages the Load-unpacked zip. The id gate derives from the pem's
public half (`extensionIdFromPem`) — hashing the private-pem file bytes directly
derives a phantom id and rejects a perfect match.

## Group 5 — `scraper/` and `widepipe/` coexisting

Not a browser group: two Python packages in one repo, and the boundary between
them. The rules live in `scraper/COEXIST.md`; the boxes below are the checks that
are visible from this side of the repo.

Automated: `scraper/tests/test_toolkit.py` (the seam and its named contract),
`scraper/tests/test_transport_confinement.py` (no request leaves without passing
the allowlist), `scraper/tests/test_manifest_handoff.py` (the emitted manifest
parses with `widepipe.manifest.parse_manifest`; the sidecar carries a session
hint, not credentials).

Manual smoke:

- [x] `python -m scraper doctor` names the widepipe it bound, its version, and
      the transport, redaction and manifest-parser functions in use
      (demonstrated 2026-12-03: `widepipe_version: 0.2.0`, sibling checkout).
- [ ] `pip install -e ../widepipe` then `pip install -e .` from a clean venv; a
      missing widepipe makes the scraper fail with `ToolkitMissing` naming the
      absent name, not a bare `ModuleNotFoundError`.
- [ ] `grep -rn "import scraper" widepipe/` is empty — the dependency points one
      way, and a widepipe that imports the pipeline's own client has grown a
      discovery lane.
