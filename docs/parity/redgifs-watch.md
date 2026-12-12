# Parity report — redgifs-watch

- page: https://www.redgifs.com/watch/unusedeasygoingtadpole
- lane: scraper  ·  mode: -
- run: 2026-12-12 14:40
- verdict: **PENDING**

> note: watch page is client-rendered; the known-good lane for this site is the redgifs adapter (api.redgifs.com temp auth -> urls.hd), recorded here so a miss below reads as a gap, not a surprise

## Repo side

- state: miss
- assets yielded: 0
- miss reason: scraper yielded no media urls (rc=3)
- lane tail:  1 refused
reasons   robots-unreadable:http-403=1
findings  0
assets    0 handed off, 0 already known, 0 stale-signature, 0 re-tokened
halt      seed-unreadable  (seed-unreadable at https://www.redgifs.com/watch/unusedeasygoingtadpole: robots-unreadable:http-403)
no media evidenced; nothing written


## VDH side

- state: pending
- step: open https://www.redgifs.com/watch/unusedeasygoingtadpole in the browser profile that has Video Download Helper
- step: let VDH detect and download the page's media
- step: copy the downloaded file into A:\parity-vdh\redgifs-watch
- step: re-run: python scripts/parity_vdh.py --site redgifs-watch

## Field diff

| field | repo | vdh | verdict |
|---|---|---|---|
| parity | - | - | repo=miss vdh=pending (scraper yielded no media urls (rc=3)) |

