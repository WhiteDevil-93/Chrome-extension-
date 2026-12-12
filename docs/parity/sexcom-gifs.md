# Parity report — sexcom-gifs

- page: https://www.sex.com/en/gifs
- lane: adapter  ·  mode: remote-probe
- run: 2026-12-12 14:40
- verdict: **PENDING**

## Repo side

- state: ok
- assets yielded: 1
- chosen asset: https://videos2.sex.com/407225/preview_240p.mp4
- facts: {"container": "mp4", "resolution": "302x170", "duration": 5.1, "bytes": "84471"}

## VDH side

- state: pending
- step: open https://www.sex.com/en/gifs in the browser profile that has Video Download Helper
- step: let VDH detect and download the page's media
- step: copy the downloaded file into A:\parity-vdh\sexcom-gifs
- step: re-run: python scripts/parity_vdh.py --site sexcom-gifs

## Field diff

| field | repo | vdh | verdict |
|---|---|---|---|
| parity | - | - | repo=ok vdh=pending |

