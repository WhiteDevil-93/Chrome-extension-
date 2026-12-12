# Fixtures

Loopback acceptance targets for the widepipe Widevine pipeline. Everything
here is **synthetic**: the fixtures mint licences from the challenge itself,
so a green cell proves the pipeline (challenge → POST → parse → keys), never
the key material. See `keys/README.md` for the three-clause verdicts.

## Components

| Piece | Role |
|---|---|
| `licence_fixture.py` | Licence endpoint. `GET /` and `GET /no_auth` → `Pong!`; `POST /no_auth` → synthetic licence built from the challenge (same request_id, same contexts, session key RSA-wrapped to the device whose `client_id` the challenge carries). With `--require-session`, `POST /no_auth` demands a known `X-Fixture-Session` token and answers 401 with zero licence bytes otherwise — owned by `fixtures/session_gate_check.py` (EXPECTATIONS E13). Pure stdlib + `cryptography`. |
| `static_server.py` | Manifest + entitlement gate for the CLI `acquire` flow. `GET /entitlement` → 200 (toy gate: it does **not** check credentials); `GET /manifest.mpd` → static DASH MPD whose `<cenc:pssh>` and `laurl` point at the licence fixture. Reads `.tmp-probe/pssh_b64.txt` (run from the repo root). Licence port comes from `WIDEPIPE_FIXTURE_LICENCE_PORT` (default 14431). |
| `docker-compose.yml` + `Dockerfile` | The spun-up licence fixture. Host port **14435** → container 14431. Build context is the repo root (`..`); keys are mounted RO from `../keys`, never baked into the image. |
| `ci-test-device.wvd` | **Synthetic CI-only device** (fresh RSA key, never provisioned). Committed because `keys/*.wvd` is git-ignored, so a fresh CI clone would have no device for the smoke cell. Regenerate with `mint_ci_device.py`. Not a credential in any real sense, but treat it like one if you publish the repo. **Not mounted by compose** — CI and local runs copy it into `keys/` before boot (`cp fixtures/ci-test-device.wvd keys/`); a challenge from any other blob names the mounted set in its 500.
| `ci_cell1.py` | CI smoke cell 1: sign a challenge with the given device, POST to the fixture, verify the licence with the harness's pure-Python `parse_license`. Needs only `cryptography`. | Prints `world=<commit> dirty=<yes|no>` at boot, so any anomalous run self-attributes to the checkout that produced it.
| `denial_gate.py` | Standalone 401 gate (`GET /entitlement` → 401, everything else 404) on 127.0.0.1:14498 — the prototype for the fixture-gate ticket, since landed in `licence_fixture.py` itself (`--require-session`). Kept for the entitlement-side cell 4 probe. |

## Booting (host)

```bash
cd fixtures
docker compose up -d --build
docker compose ps      # expect: Up (healthy)
curl http://127.0.0.1:14435/    # "Pong!" from OUTSIDE the container
```

Local (no Docker) equivalent:

```bash
python fixtures/licence_fixture.py --port 14431   # licence endpoint
python fixtures/static_server.py --port 14434     # manifest + gate (repo root;
                                                  # WIDEPIPE_FIXTURE_LICENCE_PORT=14435
                                                  # to point the MPD at the docker port)
```

## Recorded state — 2026-12-02 (widepipe end-to-end check)

- `docker compose up -d --build` boots clean on Docker 29.5.3 / compose v5.1.4;
  container reaches `Up (healthy)`; Pong answers from outside the container
  on **14435**; `docker compose run --rm licence-proxy python -c
  "import scripts.widevine_fixture; ..."` imports fine in-container.
- **No tripwires hit** on this boot (the handoff's three known ones — bind
  address, key-mount UID/permission, WORKDIR/COPY drift — did not fire;
  the bind is `0.0.0.0:14431` in the Dockerfile CMD and the keys mount is RO
  from `../keys`). The in-container bind is the container's own netns; the
  host-side socket is published on `127.0.0.1` only (M-88), so nothing here
  listens on the LAN.
- Four-cell matrix (target `http://127.0.0.1:14435/no_auth`) — all green:
  - Cell 1 (community blob) / Cell 2 (sony blob): plugin live exchange →
    200, `parse_license` clean, 1 CONTENT key, 32-hex kid/key pairs, kid
    matches the requested PSSH KID. (Probe: `.tmp-probe/cell_probe.py`.)
  - Cell 3: CLI `acquire` dry-run → `ok: true, dryRun: true, keyCount: 0`
    (real signed payload, zero licence egress); live → `ok: true,
    keyCount: 1`, mux plan emitted, key redacted in the log.
  - Cell 4 (negative, bad/expired session header): **classified refusal, no
    crash** — a 401 gate (`fixtures/denial_gate.py`, promoted from the
    session's `.tmp-probe/` scratch; prototype for the `REQUIRE_SESSION=1`
    ticket, on 14498) makes the session bootstrap's `/entitlement` answer
    401, so the harness classifies it on the 401/403 `entitlement-denied`
    branch:
    `SessionError: session not entitled (401/403) — aborting, no download`,
    clean JSON, exit 1, zero stderr bytes. (An earlier variant pointed the
    origin at the fixture itself, whose gate surface answers 404 → the
    distinct `missing-resource` branch, also clean; the two branches are
    separate verdicts and both classify without a traceback.) Both branches
    are also pinned by the adversarial mock suite
    (`widepipe/tests/adversarial-access/test_entitlement.py`), green in the
    same run. The 401 here comes from the gate, not the licence route; the
    licence route's own credential boundary is `licence_fixture.py
    --require-session` (E13, owned by `fixtures/session_gate_check.py`),
    which answers 401 with zero licence bytes for missing, wrong or expired
    tokens and 200 + a parseable licence for a valid one.
- CI: the smoke step in `.github/workflows/ci.yml` now runs Pong **plus**
  cell 1 (`fixtures/ci_cell1.py` with the committed synthetic device) after
  the image build. Image is layer-cached, so the added cost is seconds.

## Port drift note

The handoff for this check referred to `http://127.0.0.1:14431` as the
*outside* target; that is the **container-side** port. The compose file
publishes `14435:14431`, so from the host the target is
`http://127.0.0.1:14435/no_auth`. `14431` is the local (non-Docker) fixture's
default port. Both are the same fixture code.
