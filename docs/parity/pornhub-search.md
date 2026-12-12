# Parity report — pornhub-search

- page: https://www.pornhub.com/video/search?search=cock+slut+training
- lane: scraper  ·  mode: -
- run: 2026-12-12 14:40
- verdict: **PENDING**

## Repo side

- state: miss
- assets yielded: 0
- miss reason: scraper yielded no media urls (rc=3)
- lane tail:    0 read, 1 refused
reasons   not-in-allowlist=1
findings  0
assets    0 handed off, 0 already known, 0 stale-signature, 0 re-tokened
halt      seed-unreadable  (seed-unreadable at https://www.pornhub.com/video/search?search=cock+slut+training: not-in-allowlist)
no media evidenced; nothing written


## VDH side

- state: pending
- step: open https://www.pornhub.com/video/search?search=cock+slut+training in the browser profile that has Video Download Helper
- step: let VDH detect and download the page's media
- step: copy the downloaded file into A:\parity-vdh\pornhub-search
- step: re-run: python scripts/parity_vdh.py --site pornhub-search

## Field diff

| field | repo | vdh | verdict |
|---|---|---|---|
| parity | - | - | repo=miss vdh=pending (scraper yielded no media urls (rc=3)) |

