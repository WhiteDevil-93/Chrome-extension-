# Parity report — pmvhaven-watch

- page: https://pmvhaven.com/video/xmas-last-xmas-mk3_6b1350b846e9de61f7a8eea4
- lane: scraper  ·  mode: remote-probe
- run: 2026-12-12 13:39
- verdict: **PENDING**

## Repo side

- state: miss
- assets yielded: 87
- chosen asset: https://pmvhaven.com/video/videos/eldarsamus_-_xmas_last_xmas_mk3_1796427960270_r11lfbok.mp4/1080p.m3u8
- miss reason: asset refused (404)

## VDH side

- state: pending
- step: open https://pmvhaven.com/video/xmas-last-xmas-mk3_6b1350b846e9de61f7a8eea4 in the browser profile that has Video Download Helper
- step: let VDH detect and download the page's media
- step: copy the downloaded file into A:\parity-vdh\pmvhaven-watch
- step: re-run: python scripts/parity_vdh.py --site pmvhaven-watch

## Field diff

| field | repo | vdh | verdict |
|---|---|---|---|
| parity | - | - | repo=miss vdh=pending (asset refused (404)) |

