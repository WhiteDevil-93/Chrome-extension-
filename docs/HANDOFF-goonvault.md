# Job Card — Ablierated media downloader

Snapshot date: 2026-12-05. Branch `main`, HEAD = `3c1ce6b docs: hand-off notes…`,
**pushed to origin/main (0 ahead / 0 behind)**. Extension version **2.5.4**.

Two programs live here — keep them apart:
- **GoonVault** (`A:\Suite\app\goonvault.pyw`) — Tkinter host that now owns the tor daemon.
- **Ablierated extension + Python scraper/hub/widepipe** (`A:\ablierated-media-downloader`).

---

## DONE & VERIFIED

### 1. GoonVault hosts a standalone tor daemon (DONE)
`goonvault.pyw` spawns `tor.exe` (chocolatey build, v0.4.9.17) as a SOCKS5 daemon on
`127.0.0.1:9050`. Minimal torrc = `SocksPort 9050` only (this Windows build rejects
`Trusted`/`NoSandbox` in a torrc). Added to the "is it up?" panel, an engine chip +
"Start tor" button, and `_refresh_engine` probes :9050 every 15s.
- Daemon bootstraps 100%; SOCKS5 ack `05 00` on :9050.
- Strong proof: `requests.get('http://example.com', proxies={'all':'socks5h://127.0.0.1:9050'})` → HTTP 200 in 0.6s.
- Hub resolver routes `.onion` → `socks5://127.0.0.1:9050`; loopback stays direct.
- NOT auto-started on launch — chip shows "is :9050 up"; click "Start tor" if off after reboot.

### 2. Scraper toolbelt fully wired into the run loop (DONE, commit `0ea9acb`)
Built-but-unused lanes now actually engage in `scraper/scraper/run.py`:
- **range discipline / Pacer** — always on at the one door: 429 sets the base window, a
  5xx the capped backoff curve; next same-host page refused unsent. No opt-in.
- **scroll driver** — drives same-host load-more feeds to idle/dead/cursorless. Opt-in `--scroll`.
- **api reflector** — replays browser's recorded GETs once, harvests returned media. Opt-in `--api-records FILE`.
- enumeration stays out on purpose (operator decision); witness lane keeps its opt-in.
Tests prove each engages AND the opt-ins stay off by default.

### 3. Onion-services store (DONE, commit `146ab7b`)
`scripts/onion_services.py` + `scripts/onion_services.db` (standalone SQLite; does NOT
touch hub.db or dedup). Schema: `services( url PK | status | title | media_count | media_urls | error | last_seen | live )`.
Verbs: `seed`, `list [--live]`, `refresh [limit]` (re-checks via :9050, won't downgrade a live record).
737 records / 161 live. `.db` gitignored (`*.db`), the `.py` committed.

### 4. Widevine — present, opt-in, fail-closed (no change needed)
CENC/Widevine (`WIDEVINE_SYSTEM_ID` bg:3025) + `requestWidevineKeys` only fire when you
supply `widevineDevice`/`widevineLicenseUrl`. widepipe side gated behind `WIDEPIPE_ENABLE_LIVE_PATH=1`.
Correct to leave opt-in: most streams aren't DRM; can't decrypt without a device blob + licence server.

### 5. Hygiene / CI (DONE)
Root `ruff.toml` lint gate; hub runtime state untracked (`git rm --cached`); `.gitattributes`
LF normalization; requests added to hub/pyproject; JS cross-platform fixes. **All gates green:**
full Python suite **609 passed, 7 skipped**, ruff clean across hub/widepipe/scripts/scraper,
JS/Jest suites green, CI freshness exit 0.

---

## CURRENT GOAL — generalizing "follow links" (the live task)

### The user's question (answered, diagnosed)
In the popup, selecting **"This page"** (`scope='tab'`) + **"Include media from linked pages"**
then pressing **Download this page** follows/opens nothing on pmvhaven. Traced:
- "This page" = `scope='tab'` (bg:1820 / popup.js). Item=`single`, This page=`tab`, All pages=`tabs`.
- Pressing it runs `scanLinks` (bg:10443): a **one-level fetch crawl** of linked pages — it never opens tabs.
- Tab-opening is `crawlCardsInTabs`, gated on `crawlListing = scope!=='single' && (listing || domLinks>0)` (popup.js:640).
- On pmvhaven home (`https://pmvhaven.com/`): **`isListingPageUrl("/") === false`** (bg:2374 only matches `/c|best|tag…`, `/search`, `/videos/<≤6>`), so the tab-opening crawl never fires.
- Even when scanLinks fetches card pages, pmvhaven's video is **client-side Nuxt config** with `\u002F`-escaped `.m3u8` on an S3 CDN host → a no-JS fetch yields no parseable media → 0 streams.

### pmvhaven was given as ONE EXAMPLE — generalize to EVERY site
The user does not want per-site tuning. Extrapolate the pmvhaven data points into general rules:
- **listing detection** must be structural (a page whose repeated same-origin links share a counter / many card-shaped anchors), not a hardcoded path list.
- **media extraction from fetched pages** must decode JS-config blobs (unicode escapes `\u002F`, and unquoted-key `{…}` config objects) so client-side manifests become real URLs on their true host.

### What was actually done (this turn)
**B — DONE & committed (`4cac3a5`).** The two Python detector fixes, generalized from pmvhaven:
- `manifest_hunter` now scans an **escape-decoded copy** of the page text so a manifest
  spelled with `\u002F` slashes reassembles onto its **real CDN host**; a literal-backslash
  fragment is dropped (a real URL never has one) instead of glued onto the page origin.
- `state_spelunker` matches `window.__NUXT__.config=` (Nuxt 3's shape, distinct from
  `__NUXT__={}`), balances each assignment's braces on its own (so an empty twin no longer
  shadows the populated sibling), and **quotes bare JS-object keys** on a parse-fail retry.
- Both keep failing closed. Tests pin the discrimination; live proof: seeding a pmvhaven
  card page now queues `…ovh.net/videos/THUGGIES….mp4/1080p.m3u8` (was 2 PNGs). Suite 393 passed, ruff clean.

**A — NOT needed; already structural.** Re-traced: the popup's card-crawl gate is
`crawlListing = scope!=='single' && (looksLikeListing(url) || domLinks.length>0)` (popup.js:640),
and `domLinks` come from a **DOM probe** (`collectMediaLinks`, floor 6, media-path shapes only).
On pmvhaven home the anchors `/video/<slug>` PASS `isMediaForPath` (30 matches) and `isVideoPageUrl`
(30 matches), so crawlListing is already true and tabs DO open. The hardcoded `isListingPageUrl`
path list is only a maxLinks hint, not the gate. So "This page" following links is NOT blocked by
listing detection.

### Honest state on the popup symptom (not yet reproduced headlessly)
The screenshot (68 detected, "This page", include-linked checked, nothing downloaded) points at the
card pages' media being **client-side Nuxt**. In a live rendered tab the player mounts an HLS source
the extension's MutationObserver detects (content.js:342 `.m3u8`). Two possible causes remain,
neither confirmed without the browser:
1. tabs open but the player needs a click/scroll before it mounts (mount-timing), or
2. the opened card tabs' media is harvested but queued under a host/session that drops them.
### Live reproduction attempt (this turn) — outcome
Drove chrome-devtools: opened pmvhaven home with the extension's service worker present. Confirmed
headlessly and cleanly:
- Home DOM: **30 `/video/<slug>` card links, 0 `<video>` elements** (cards are detail pages).
- A raw `fetch` of a card page returns the HLS only as a `\u002F`-escaped Nuxt-config string —
  **no clean m3u8 until decoded** (matches the B1 fix; the extension's own DOM sniffer needs the
  player to *mount* an HLS source after JS runs, which a no-JS fetch never triggers).
- The devtools-opened tab reported `window.__ablieratedContentLoaded === false` — the extension's
  content script did not run there, so its runtime detection can't be observed via this harness.
- Driving background.js message actions (`scanLinks`, even a trivial `sendMessage`) from evaluate_script
  **timed out at 60s** (the heavy Nuxt page + ad iframes wedge the tab; close_page also timed out).

So the headless harness cannot observe the popup's crawl result here. What IS established: card media is
client-side, escaped, and needs a rendered+age-verified tab to mount. The two general causes remain
(a) player mount-timing/age-gate before HLS mounts in an opened card tab, (b) fetched-card scrape lacking
the decode fix. To confirm which, reproduce in the **live Suite tab** (not devtools new_page): open pmvhaven
home, verify age-gate entered, set scope=This page + include-linked, press Download this page, and read the
queue — then fix that specific cause.

### Open before continuing (user will direct)
- Implement A and/or B, then re-run live on pmvhaven to prove "Download this page → include linked pages" queues the real HLS streams (not 2 PNGs).
- Keep generalizing: validate against other shapes already seen (RedGIFs `/gifs/<slug>`, Eporner `/login/<b64>`, sex.com, faphouse, onion channels) so a fix doesn't regress those.
