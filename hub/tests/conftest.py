"""Shared fixtures for hub tests."""

import json
import sys
import threading
import time
from pathlib import Path

import pytest
import uvicorn
import httpx

sys.path.insert(0, str(Path(__file__).parent.parent))

from hub.db import HubDB
from hub.disk import DiskManager
from hub.telemetry import Telemetry
from hub.auth import AuthManager
from hub.app import make_app

ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"


@pytest.fixture
def tmp_hub(tmp_path):
    """A running hub on an ephemeral port, in a thread."""
    config = {
        "token": "test-token-abc123",
        "nonce": "test-nonce-xyz789",
        "paired_origin": None,
        "root_dir": str(tmp_path / "root"),
        "port": 0,
    }
    db = HubDB(tmp_path / "hub.db")
    disk = DiskManager(Path(config["root_dir"]))
    telemetry = Telemetry(db)
    auth = AuthManager(config["token"], None, config["nonce"])
    app = make_app(config=config, db=db, disk=disk, telemetry=telemetry, auth=auth)

    # pick a free port
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    config["port"] = port

    uvicorn_config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(uvicorn_config)
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    time.sleep(1.2)

    client = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=10.0)
    client.headers["origin"] = ORIGIN
    client.headers["authorization"] = f"Bearer {config['token']}"

    class Ctx:
        pass

    ctx = Ctx()
    ctx.client = client
    ctx.auth = auth
    ctx.db = db
    ctx.disk = disk
    ctx.telemetry = telemetry
    ctx.config = config
    ctx.port = port
    ctx.tmp = tmp_path
    ctx.server = server

    yield ctx

    server.should_exit = True
    time.sleep(0.4)
    db.close()


@pytest.fixture
def pair_token(tmp_hub):
    """Pair the hub and return (token, client-with-auth)."""
    r = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789", headers={"origin": ORIGIN})
    assert r.status_code == 200
    token = r.json()["token"]
    tmp_hub.client.headers["authorization"] = f"Bearer {token}"
    return token
