# Parity report — cenc-drm

- page: (undesignated)
- lane: scraper  ·  mode: -
- run: 2026-12-12 13:39
- verdict: **PENDING**

## Repo side

- state: pending
- assets yielded: 0

## VDH side

- state: pending
- step: open <designated page> in the browser profile that has Video Download Helper
- step: let VDH detect and download the page's media
- step: copy the downloaded file into A:\parity-vdh\cenc-drm
- step: re-run: python scripts/parity_vdh.py --site cenc-drm

## Field diff

| field | repo | vdh | verdict |
|---|---|---|---|
| parity | - | - | repo=pending vdh=pending (owner designation; no CENC page named in docs; public Widevine CENC demo players (e.g. bitmovin magic-player) are the candidate shape) |

## Phase 4 acceptance status (2026-12-12)

The drm-unarmed miss-word is implemented and pinned (vocabulary, humanized
remedy line, dropClass tag on the Widevine unarmed path, errorCode on the
failed row). The real-page acceptance — a designated CENC page showing
drm-unarmed with the remedy line — stays pending owner designation of the
slot; the mechanism is in place and the pin suite proves the word renders.
