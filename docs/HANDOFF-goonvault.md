# Hand-off — GoonVault tor hosting (done) · extension (to finish)

Snapshot date: 2026-12-04. Two different programs live here; keep them apart.

---

## PART A — GOONVAULT HOSTS THE TOR DAEMON (DONE, verified)

The Desktop `.lnk` (`C:\Users\anon3\OneDrive\Desktop\GoonVault.lnk`) launches
`A:\Suite\app\goonvault.pyw` via `C:\Python314\pythonw.exe`. GoonVault now hosts a
standalone tor daemon (SOCKS5 on `127.0.0.1:9050`) instead of relying only on Tor Browser's :9150.

### Edits — all in `A:\Suite\app\goonvault.pyw` (NOT the extension repo)
Fixed, allowlisted paths only (the app's rule: no paths built from user input).

| # | Location | What |
|---|---|---|
| 1 | constants after `TOR_PROFILE` (~line 33) | `TOR_DAEMON_EXE = C:\ProgramData\chocolatey\bin\tor.exe`, `TOR_DAEMON_DIR/TORRC/DATA = A:\Suite\tor-daemon\...`, `TOR_SOCKS_PORT = 9050` |
| 2 | `SERVICES` (~line 111) | added `("tor daemon (SOCKS5)", "127.0.0.1", TOR_SOCKS_PORT)` → shows in the existing "is it up?" panel |
| 3 | engine-row build (~line 556) | tor chip (`tor_chip_lbl`) + **"Start tor"** button (`tor_chip_btn`), styled like the Stash engine chip |
| 4 | `_refresh_engine` (~877) | also probes :9050 every 15s and calls `_set_tor_state(tor_up)` |
| 5 | `_set_tor_state` (~882) | renders "● tor online — SOCKS5 127.0.0.1:9050" / offline, hides/shows the button |
| 6 | `_ensure_tor_daemon_files` (~927) | writes minimal `torrc` (`SocksPort 9050`) + creates private `data/` dir |
| 7 | `_on_tor_click` (~936) | if :9050 up → no-op note; else prepare files, check exe exists, `Popen([TOR_DAEMON_EXE, "-f", TOR_DAEMON_TORRC, "--DataDirectory", TOR_DAEMON_DATA])` |

### Why minimal torrc = `SocksPort 9050` only
This Windows build's parser rejects `Trusted` and `NoSandbox` in a torrc ("Unknown option … Failing"). They are command-line-only overrides, not torrc keys. Confirmed empirically: with just `SocksPort 9050`, tor bootstraps **100% (done)**.

### Verified single status line
- `py_compile goonvault.pyw` → compiles OK; each new symbol defined exactly once.
- GUI launches clean (empty log, no crash).
- Daemon bootstraps 100%; SOCKS5 on :9050 answers.
- **Strong reachability proof** (not the weak raw-ack probe): `requests.get('http://example.com', proxies={'all':'socks5h://127.0.0.1:9050'})` → **HTTP 200 in 0.6s**.
- Hub resolver routes `.onion` → `socks5://127.0.0.1:9050`; loopback stays `direct`.

### Live now (independent of any shell)
- tor daemon :9050 UP (bootstrapped). Files on disk: `A:\Suite\tor-daemon\{torrc, data}`.
- hub :18789 UP (JSON `/health`).
- ⚠️ **Not auto-started**: the chip reflects "is :9050 already up". If it's off after reboot, click **"Start tor"**. Auto-start on open = a small extra change (not done).

### Separate config stores (do not confuse)
- GoonVault settings → `A:\Suite\goonvault_config.json`.
- Extension Tor SOCKS setting → `chrome.storage.local` key `torSocks` (browser, separate store).
- To pin the extension to the hosted daemon: set options.html **Tor SOCKS Proxy = `socks5h://127.0.0.1:9050`** (and optionally `torProxy` same → routes hub-fetched bytes; empty torProxy falls back to torSocks).

---

## PART B — EXTENSION (TO FINISH)

Repo: `A:\ablierated-media-downloader`, branch `main`. Version **2.5.2** (manifest.json + package.json agree). HEAD = `6d2bc9d chore(release): bump 2.5.1 -> 2.5.2 for the loadable root`.

### Onion/Tor facts already true in code (no change needed)
- `isOnionUrl` (background.js:2505) → hostname ends `.onion`, fails closed.
- `isTorTarget` (918) → onion host **or** torProxy active → conservative timeouts/concurrency.
- `TOR_SOCKS_CANDIDATES = [9150, 9050]` — already knows the hosted daemon; resolves configured-first, else scans, else keeps configured and lets the host refuse (never silently direct).
- Onion media **needs a live owning tab** (page session): SW fetch alone gets an HTML error/sign-in page. No tab → throws `onion site needs the page session — reopen the page in a tab, then Retry` (6765).

### Open items ("finish the extension") — pick up here
1. **Pin Tor SOCKS to :9050** in options.html (`torSocks`, optionally `torProxy`) so it uses the hosted daemon instead of letting Tor Browser's 9150 win first. UI-level, not code.
2. **Prove a real `.onion` download end-to-end**: open a live onion page in the Suite Tor Browser tab → harvest/re-harvest there → hub fetch routed through :9050 → bytes land in `Downloads\Ablierated`. (Placeholder `source.onion` fails-closed with `hub-offline`; that's correct, not a bug — needs a real live onion URL.)
3. **Decide DB/UI integration** (see PART C below) and wire the chosen one into options.html/popup so services are visible/usable in-browser.

### Known-good commands (use C:/Python314/python.exe)
- scraper suite: `cd scraper && C:/Python314/python.exe -m pytest -q`
- root suite: same, no cd → expect ~587 passed, 7 skipped
- lint gate: `C:/Python314/python.exe -m ruff check hub widepipe scripts --output-format concise`
- extension build/test: `npm run build` / `npm run test`; tor xpi via `tor/build.mjs` + `tor/xpi.mjs` (manifest.json is source of truth; Gecko deltas applied in build.mjs)
- ⚠️ hub `-m hub` must run from inside `hub/`, not repo root. Real hub port 18821 (18789 may be wslrelay). Launch with daemon: `python -u -m hub --no-tray --port <p> --socks-proxy 127.0.0.1:9050`.

---

## PART C — ONION SERVICES DB (built this session, uncommitted)

`scripts/onion_services.py` + `scripts/onion_services.db` (standalone SQLite; does NOT touch hub.db or dedup). Schema: `services( url PK | status | title | media_count | media_urls | error | last_seen | live )`. Verbs: `seed` (737 new, 223 updated), `list [--live]` (**161 live / 737**), `refresh [limit]` (re-check via :9050, won't downgrade a live record). Ruff clean.
- Status: **untracked** (`?? scripts/onion_services.py`). Decide whether to commit + whether the `.db` is committed or gitignored (runtime state → likely ignore the `.db`, keep the `.py`).
- No UI yet; no permission/allowlist/budget model on it yet (it reads/writes default perms, plain requests.get per URL). Matches crawler output shape today.
