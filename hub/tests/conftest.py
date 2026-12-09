"""Shared fixtures for hub tests."""

import shutil
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn

sys.path.insert(0, str(Path(__file__).parent.parent))

from hub.app import make_app
from hub.auth import AuthManager
from hub.db import HubDB
from hub.disk import DiskManager
from hub.telemetry import Telemetry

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
        "widepipe": {
            "enabled": True,
            "python": sys.executable,
            "root": str(Path(__file__).resolve().parents[2] / "widepipe"),
            "engines": {
                "127.0.0.1": {
                    "provider": "clearkey",
                    "licence_client": "clearkey",
                    "executor": "mp4decrypt",
                }
            },
            "tools": {
                "mp4decrypt": shutil.which("mp4decrypt") or (
                    r"C:\AI-Apps\Bento4\mp4decrypt.exe"
                    if Path(r"C:\AI-Apps\Bento4\mp4decrypt.exe").is_file() else ""),
                "ffmpeg": shutil.which("ffmpeg") or "",
            },
        },
    }
    db = HubDB(tmp_path / "hub.db")
    disk = DiskManager(Path(config["root_dir"]))
    telemetry = Telemetry(db)

    # pick a free port
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    config["port"] = port
    # The hub's own origin joins the accepted set exactly as __main__ builds it:
    # the served console posts same-origin and a browser always carries Origin.
    auth = AuthManager(config["token"], None, config["nonce"],
                       self_origins=[f"http://127.0.0.1:{port}", f"http://localhost:{port}"])
    app = make_app(config=config, db=db, disk=disk, telemetry=telemetry, auth=auth)

    uvicorn_config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(uvicorn_config)
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    # M-117: a fixed sleep is a flake generator and a suite-time tax. Poll the
    # listening socket until the server accepts, bounded so a dead startup
    # fails the test loudly instead of hanging.
    deadline = time.time() + 10.0
    while True:
        with socket.socket() as probe:
            probe.settimeout(0.25)
            try:
                probe.connect(("127.0.0.1", port))
                break
            except OSError:
                if time.time() > deadline:
                    raise RuntimeError(
                        f"hub test server did not start on port {port}") from None
                time.sleep(0.05)

    client = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=10.0)
    client.headers["origin"] = ORIGIN
    client.headers["authorization"] = f"Bearer {config['token']}"

    class Ctx:
        pass

    ctx = Ctx()
    ctx.app = app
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
    # Stop the worker pool the way a graceful shutdown does and join it, so no
    # thread outlives the db close below and prints "Cannot operate on a closed
    # database" from teardown.
    try:
        ctx.app.state.worker_stop.set()
        thread = ctx.app.state.worker_handle.get("thread")
        if thread is not None:
            thread.join(timeout=5)
    except Exception:
        pass
    db.close()


@pytest.fixture
def pair_token(tmp_hub):
    """Pair the hub and return (token, client-with-auth)."""
    r = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789", headers={"origin": ORIGIN})
    assert r.status_code == 200
    token = r.json()["token"]
    tmp_hub.client.headers["authorization"] = f"Bearer {token}"
    return token
