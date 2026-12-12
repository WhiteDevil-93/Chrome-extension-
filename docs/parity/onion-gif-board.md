# Parity report — onion-gif-board

- page: http://t3qi4hdmvqo752lhyglhyb5ysoutggsdocmkxhuojfn62ntpcyydwmqd.onion/
- lane: onion-socks  ·  mode: -
- run: 2026-12-12 13:39
- verdict: **PENDING**

## Repo side

- state: miss
- assets yielded: 2048
- miss reason: onion media did not download over socks

## VDH side

- state: pending
- step: open http://t3qi4hdmvqo752lhyglhyb5ysoutggsdocmkxhuojfn62ntpcyydwmqd.onion/ in the browser profile that has Video Download Helper
- step: let VDH detect and download the page's media
- step: copy the downloaded file into A:\parity-vdh\onion-gif-board
- step: re-run: python scripts/parity_vdh.py --site onion-gif-board

## Field diff

| field | repo | vdh | verdict |
|---|---|---|---|
| parity | - | - | repo=miss vdh=pending (onion media did not download over socks) |

