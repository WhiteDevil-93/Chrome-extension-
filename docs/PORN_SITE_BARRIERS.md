# Porn-site barrier survey — 2026-12-06

Method: three client identities per site (`curl_cffi` chrome133/firefox133
impersonation vs bare curl TLS), one homepage probe each, then one server-rendered
listing page + one video page per reachable site. Residential IP, ~30 requests
total. Nothing downloaded beyond page HTML. Raw data was scratch (`​.tmp-barriers*.json`).

## The matrix

| Site | Edge / bot wall | Bare-client gate | Age gate | Stream tech (video page) | DRM |
|---|---|---|---|---|---|
| pornhub.com | openresty + **Aylo fingerprint cookies** (`fg_*`, `comp_detect-cookies`, `bs`) | **yes — bare curl cut at connection level** (`ConnectionError`) | interstitial + reCAPTCHA | **HLS m3u8 + progressive MP4** in `mediaDefinitions` JSON, **token-gated URLs** | none observed |
| redtube.com / youporn.com / tube8.com | openresty, one shared Aylo stack (`LBSERVERID`, `PHPSESSID`, `__s`, `ss`, `ua`) | yes — bare curl cut | interstitial + reCAPTCHA | progressive **MP4** via `mediaDefinitions`, token-gated | none observed |
| xvideos.com | nginx (AVN) | no — bare curl passes | interstitial | AVN backend; CDN `hls-cdn77.xvideos-cdn.com` | none observed |
| porn.com | nginx (**AVN** — same backend as xvideos; `/out/` redirect links encode xvideos video IDs) | no | none observed | **HLS (xvideos CDN) + mediaDefinitions** | none observed |
| xhamster.com | **Cloudflare** (unmanaged) | no — bare curl passes | interstitial + reCAPTCHA | **HLS m3u8** + quality variants | none observed |
| spankbang.com | **Cloudflare managed challenge** (`cf-mitigated: challenge`, "Just a moment…") | **everything non-JS gets 403** — home *and* deep pages | behind the challenge | unknown behind challenge | — |
| eporner.com | nginx | no | interstitial | **direct MP4** | none |
| tnaflix.com | nginx | no | interstitial | **direct signed MP4** (`sl109.tnaflix.com/…mp4?rs=…&rb=…&secure=…`) — token in query | none |
| motherless.com | **— domain dead —** NXDOMAIN at the `.com` TLD via Cloudflare DoH (not a block, not a gate) | — | — | — | — |

## Barrier taxonomy (what actually stands between a downloader and bytes)

1. **TLS fingerprint gate** — the Aylo stack cuts bare curl clients at the socket
   (`ConnectionError`, no HTTP). Python-requests' handshake passed from this line;
   curl's did not. A downloader lane that dies at connect on these hosts needs
   handshake impersonation, not a better User-Agent.
2. **JS competence cookies** — Pornhub/Aylo plant `fg_*` + `comp_detect-cookies`:
   a first-party script proves a real JS environment. Non-JS clients get the page
   but the cookies never mature.
3. **Age interstitial** — universal; one cookie (`bs` on Aylo, equivalents elsewhere)
   after the confirm. Solved once per browser profile.
4. **reCAPTCHA** — on the Aylo family + xhamster, on interstitial/edge paths, not
   on every request.
5. **Cloudflare managed challenge** — spankbang only, among these. Solves itself
   in a real browser tab; no headless-ish lane passes.
6. **Token-gated stream URLs** — every major here: Aylo `expires`/`token`, tnaflix
   `secure=`. The stream URL is bound to the page session; replay must keep the
   query string, and often the UA/cookies that received it.
7. **JS-rendered listings** — xvideos/xhamster/redtube homepages carry no video
   links in HTML; scrapers must use listing endpoints (`/new`, `/hot`, `/videos`,
   category pages, or the stale-but-usable feedburner Atom feeds).
8. **DRM** — none of the free tiers showed Widevine/PlayReady/fairplay markers.
   Everything is HLS/MP4 with tokens. The extension's Widevine machinery is for
   member/premium content elsewhere, not these pages.

## What this means for this repo

- **Page lane (real browser tab)** clears all eight barrier classes today — the
  browser solves the CF challenge, matures the competence cookies, passes the
  interstitial once, and the item jar carries the session to the token-gated URL.
- **Hub lane2** was plain `requests` with a bare `Mozilla/5.0` UA. Hardened
  2026-12-06 (`hub/hub/lanes/lane2_direct.py`): full Chrome UA string, and an
  optional `curl_cffi` chrome-impersonation fallback that answers a
  connection-level cut instead of failing the item at the door. Live-verified:
  pornhub + redtube homepages fetch 200 through the lane.
- **bypass.py** already rides `curl_cffi` impersonation (the same lane that
  fetched onion pages through Tor), so scrapers survive classes 1 and 2 by
  construction; class 5 (spankbang) still needs a real tab.
- **Onion variants**: the hub path verified end-to-end against live `.onion`
  sites earlier the same day; AVN/Aylo onion mirrors ride the same page lane.