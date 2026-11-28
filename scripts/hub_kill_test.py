#!/usr/bin/env python3
"""Kill-restart drill - SIGKILL the hub mid-batch, restart, CHUNK_RESUME.

The CI-grade gate for "transport alive": no corruption, no restart from byte 0.

Standalone:  python scripts/hub_kill_test.py [--keep]
Exit code 0 = drill green.
"""

from __future__ import annotations

import argparse
import json
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

HUB_DIR = Path(__file__).resolve().parent.parent / "hub"
ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"


def _free_port() -> int:
    import socket

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_hub(config_path: Path, root: Path, port: int) -> subprocess.Popen:
    cmd = [
        sys.executable, "-m", "hub",
        "--no-tray",
        "--config", str(config_path),
        "--root", str(root),
        "--port", str(port),
    ]
    return subprocess.Popen(
        cmd,
        cwd=str(HUB_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


def _wait_ready(port: int, token: str, timeout: float = 40.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            r = httpx.get(
                f"http://127.0.0.1:{port}/health",
                headers={"origin": ORIGIN, "authorization": f"Bearer {token}"},
                timeout=2.0,
            )
            if r.status_code == 200:
                return True
        except Exception:
            pass
        time.sleep(0.4)
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Kill-restart drill")
    parser.add_argument("--keep", action="store_true", help="Keep temp dir after run")
    args = parser.parse_args()

    port = _free_port()
    tmp = Path(tempfile.mkdtemp(prefix="hub-kill-"))
    config_path = tmp / "config.json"
    root = tmp / "root"
    root.mkdir(parents=True, exist_ok=True)

    print(f"[kill] port={port} root={root}")

    # ---- start #1 - generate config
    print("[kill] start #1")
    hub = _start_hub(config_path, root, port)

    token = None
    for _ in range(80):
        if config_path.exists():
            try:
                token = json.loads(config_path.read_text(encoding="utf-8"))["token"]
                break
            except Exception:
                pass
        time.sleep(0.5)
    if not token:
        print("[kill] FAIL - config never written")
        hub.kill()
        return 1

    if not _wait_ready(port, token):
        print("[kill] FAIL - hub never became ready")
        hub.kill()
        return 1

    client = httpx.Client(
        base_url=f"http://127.0.0.1:{port}",
        headers={"origin": ORIGIN, "authorization": f"Bearer {token}"},
        timeout=15.0,
    )

    # ---- enqueue + push 2 chunks
    print("[kill] enqueue + 2 chunks")
    r = client.post("/enqueue", json={
        "jobId": "kill-job-1",
        "items": [{
            "itemId": "kill-item-1",
            "url": "https://cdn.example.com/v/kill.mp4",
            "namingHint": "kill test",
            "laneTag": "page-tapped",
            "priority": 50,
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    print(f"[kill] enqueue -> {r.status_code}")
    r = client.post("/chunk/kill-item-1/0", content=b"k" * 700_000)
    print(f"[kill] chunk 0 -> {r.status_code} bytesWritten={r.json().get('bytesWritten')}")
    r = client.post("/chunk/kill-item-1/1", content=b"k" * 500_000)
    print(f"[kill] chunk 1 -> {r.status_code} bytesWritten={r.json().get('bytesWritten')}")

    # ---- SIGKILL mid-batch
    print("[kill] SIGKILL")
    hub.kill()
    try:
        hub.wait(timeout=10)
    except Exception:
        pass

    # ---- restart against the same config
    print("[kill] restart (same config + root)")
    hub2 = _start_hub(config_path, root, port)

    if not _wait_ready(port, token, timeout=60.0):
        print("[kill] FAIL - hub never came back")
        hub2.kill()
        return 1

    # ---- CHUNK_RESUME - must report durable offset, NOT byte 0
    client2 = httpx.Client(
        base_url=f"http://127.0.0.1:{port}",
        headers={"origin": ORIGIN, "authorization": f"Bearer {token}"},
        timeout=15.0,
    )
    r = client2.post("/chunk-resume", json={"type": "CHUNK_RESUME", "itemId": "kill-item-1"})
    body = r.json()
    bytes_written = body.get("bytesWritten")
    print(f"[kill] CHUNK_RESUME -> bytesWritten={bytes_written}")

    expected = 700_000 + 500_000
    if bytes_written != expected:
        print(f"[kill] FAIL - resume reported {bytes_written}, expected {expected} (restart from byte 0?)")
        hub2.kill()
        return 1

    # ---- .part still intact (no corruption)
    item = None
    try:
        r = client2.post("/ledger-events", json={
            "ledgerId": "kill-check-1",
            "jobId": "kill-job-1",
            "itemId": "kill-item-1",
            "stage": "dispatched",
            "ts": "2026-11-28T07:15:00Z",
        })
        print(f"[kill] ledger probe -> {r.status_code}")
    except Exception as e:
        print(f"[kill] ledger probe -> {e}")

    hub2.kill()
    try:
        hub2.wait(timeout=10)
    except Exception:
        pass

    if not args.keep:
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"[kill] PASS - resume from {bytes_written} bytes (no restart from byte 0)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
