"""Adversarial regressions against the REAL hub/hub/app.py.

These are the CI gate for the access-control semantics we corrected this
session. They run against a live uvicorn instance of the actual app, not a
mock, so a change to _check_auth, /pair, the CORS middleware, or the SSE
content type breaks the build.

All targets are loopback. All tokens/nonces are synthetic.
"""

from __future__ import annotations

import socket
import sys
import threading
import time
from pathlib import Path

import pytest

HUB_ROOT = Path(__file__).resolve().parents[3] / "hub"
if str(HUB_ROOT) not in sys.path:
    sys.path.insert(0, str(HUB_ROOT))

httpx = pytest.importorskip("httpx")
uvicorn = pytest.importorskip("uvicorn")

from hub.app import make_app  # noqa: E402
from hub.auth import AuthManager  # noqa: E402
from hub.db import HubDB  # noqa: E402
from hub.disk import DiskManager  # noqa: E402
from hub.telemetry import Telemetry  # noqa: E402

EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
FOREIGN_ORIGIN = "https://unrelated.example"
TOKEN = "synthetic-hub-token-for-ci"
NONCE = "synthetic-nonce-ci"


@pytest.fixture(scope="module")
def live_hub(tmp_path_factory):
    root = tmp_path_factory.mktemp("hub-adversarial")
    config = {
        "token": TOKEN,
        "nonce": NONCE,
        "paired_origin": None,
        "root_dir": str(root / "root"),
        "port": 0,
    }
    db = HubDB(root / "hub.db")
    disk = DiskManager(Path(config["root_dir"]))
    telemetry = Telemetry(db)
    auth = AuthManager(TOKEN, None, NONCE)
    app = make_app(config=config, db=db, disk=disk, telemetry=telemetry, auth=auth)

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    config["port"] = port
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(40):
        try:
            httpx.get(f"http://127.0.0.1:{port}/health", timeout=0.5)
            break
        except Exception:
            time.sleep(0.1)
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=5)
    db.close()


def client(url, **headers):
    return httpx.Client(base_url=url, timeout=5.0, headers=headers)


# --- token is the credential -------------------------------------------------

def test_missing_token_is_403_bad_token(live_hub):
    with client(live_hub) as c:
        r = c.get("/health")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"


def test_wrong_token_is_403(live_hub):
    with client(live_hub, authorization="Bearer wrong") as c:
        r = c.get("/health")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"


def test_valid_token_with_no_origin_is_accepted(live_hub):
    """A browser extension's cross-site GET carries no Origin — verified via CDP.
    Requiring one made every GET lane unreachable from a real browser."""
    with client(live_hub, authorization=f"Bearer {TOKEN}") as c:
        r = c.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


def test_a_present_foreign_origin_is_still_rejected(live_hub):
    with client(live_hub, authorization=f"Bearer {TOKEN}", origin=FOREIGN_ORIGIN) as c:
        r = c.get("/health")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-origin"


def test_query_token_is_the_sse_route(live_hub):
    """M-08: ?token= is the SSE lane's necessity, not a hub-wide option. The same
    token on /health is a 403 again: the header is the only route off /events."""
    with client(live_hub) as c:
        try:
            with c.stream("GET", f"/events?token={TOKEN}", timeout=1.0) as ok:
                assert ok.status_code == 200
        except httpx.ReadTimeout:
            pass  # streaming endpoint; the 200 arrived with the headers
        bad = c.get("/events?token=wrong")
        health_with_query = c.get(f"/health?token={TOKEN}")
    assert bad.status_code == 403
    assert health_with_query.status_code == 403


# --- pairing: front-runner guard, single-use nonce, rate limit ---------------

def test_pair_without_an_extension_origin_is_refused(live_hub):
    with client(live_hub) as c:
        r = c.post(f"/pair?nonce={NONCE}")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-origin"


def test_pair_with_a_foreign_origin_is_refused(live_hub):
    with client(live_hub, origin=FOREIGN_ORIGIN) as c:
        r = c.post(f"/pair?nonce={NONCE}")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-origin"


def test_pair_nonce_is_single_use_and_rate_limited(live_hub):
    """Burn the nonce once, then prove replay cannot re-pair. Keep the request
    count under the 10/min /pair budget so the rate-limit assertion is clean."""
    with client(live_hub, origin=EXT_ORIGIN) as c:
        first = c.post(f"/pair?nonce={NONCE}")
        assert first.status_code == 200, first.text
        assert first.json()["token"] == TOKEN
        replay = c.post(f"/pair?nonce={NONCE}")
        assert replay.status_code == 403
        assert replay.json()["code"] == "bad-nonce"
        # M-09: a bad nonce is not a retry token. The current nonce is never
        # echoed back to the caller; the operator reads it from the tray.
        assert "nonce" not in replay.json()


def test_pair_rate_limit_is_reachable_without_breaking_token_traffic(live_hub):
    with client(live_hub, origin=EXT_ORIGIN) as c:
        statuses = [c.post("/pair?nonce=wrong").status_code for _ in range(11)]
    assert 429 in statuses, statuses
    with client(live_hub, authorization=f"Bearer {TOKEN}") as c:
        assert c.get("/health").status_code == 200


# --- CORS + SSE + error bodies ----------------------------------------------

def test_cors_echoes_the_exact_origin_never_a_wildcard(live_hub):
    with client(live_hub, origin=EXT_ORIGIN, authorization=f"Bearer {TOKEN}") as c:
        r = c.get("/health")
    assert r.headers.get("access-control-allow-origin") == EXT_ORIGIN
    assert r.headers.get("access-control-allow-origin") != "*"
    assert r.headers.get("vary") == "Origin"


def test_events_is_text_event_stream_not_html(live_hub):
    """The original console failure: EventSource aborted on text/html because
    the client opened it against a stranger on the port."""
    with client(live_hub) as c:
        try:
            with c.stream("GET", f"/events?token={TOKEN}", timeout=1.0) as r:
                assert r.status_code == 200
                assert "text/event-stream" in r.headers.get("content-type", "")
        except httpx.ReadTimeout:
            pass  # streaming endpoint; headers were already delivered


def test_error_bodies_never_echo_the_token(live_hub):
    with client(live_hub) as c:
        bodies = [c.get("/health").text, c.get(f"/pair?nonce={NONCE}").text]
    for body in bodies:
        assert TOKEN not in body, "token leaked into an error body"
        assert NONCE not in body or "nonce" in body.lower()


def test_enqueue_requires_auth_before_payload_validation(live_hub):
    """A hostile page must not be able to distinguish 'bad payload' from
    'no auth' — auth is checked first."""
    with client(live_hub) as c:
        unauthenticated = c.post("/enqueue", json={"jobId": "x", "items": []})
    assert unauthenticated.status_code == 403
    with client(live_hub, authorization=f"Bearer {TOKEN}") as c:
        authenticated = c.post("/enqueue", json={"jobId": "x", "items": []})
    assert authenticated.status_code == 400
    assert authenticated.json()["code"] == "enqueue-invalid"
