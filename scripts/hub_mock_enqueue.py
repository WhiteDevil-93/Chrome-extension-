#!/usr/bin/env python3
"""Mock enqueue CLI - drives a fake job through the hub and prints STATUS events.

Transport proof: enqueue -> 5 fake chunks -> resume drill -> complete.
Standalone:  python scripts/hub_mock_enqueue.py [--port N]

Exit code 0 = transport green.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
import threading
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


def _read_token(config_path: Path) -> str:
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    return cfg["token"]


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


def _wait_ready(port: int, token: str, timeout: float = 30.0) -> bool:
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
    parser = argparse.ArgumentParser(description="Mock enqueue CLI - transport proof")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--keep", action="store_true", help="Keep temp dir after run")
    args = parser.parse_args()

    port = args.port or _free_port()
    tmp = Path(tempfile.mkdtemp(prefix="hub-mock-"))
    config_path = tmp / "config.json"
    root = tmp / "root"
    root.mkdir(parents=True, exist_ok=True)

    print(f"[mock] port={port} root={root}")

    # first start creates the config (token + nonce)
    print("[mock] starting hub (first run - generates token) ...")
    hub = _start_hub(config_path, root, port)

    # give it a moment to write config, then read the token
    token = None
    for _ in range(60):
        if config_path.exists():
            try:
                token = _read_token(config_path)
                break
            except Exception:
                pass
        time.sleep(0.5)
    if not token:
        print("[mock] FAIL - hub never wrote config.json")
        hub.kill()
        return 1

    if not _wait_ready(port, token):
        print("[mock] FAIL - hub never became ready")
        hub.kill()
        return 1

    print("[mock] hub ready - driving fake job")

    client = httpx.Client(
        base_url=f"http://127.0.0.1:{port}",
        headers={"origin": ORIGIN, "authorization": f"Bearer {token}"},
        timeout=15.0,
    )

    # ---- subscribe to /events in a thread, print STATUS events as they arrive
    stop_events = threading.Event()
    events_seen = []

    def _events_loop():
        try:
            with client.stream("GET", "/events", timeout=30.0) as resp:
                for line in resp.iter_lines():
                    if stop_events.is_set():
                        break
                    if line.startswith("data: "):
                        try:
                            payload = json.loads(line[len("data: "):])
                            events_seen.append(payload)
                            etype = payload.get("type")
                            if etype == "snapshot":
                                print(f"[events] snapshot seq={payload.get('seq')} jobs={len(payload.get('jobs', []))}")
                            elif etype == "status":
                                print(f"[events] status seq={payload.get('seq')} item={payload.get('itemId')} state={payload.get('state')} bytes={payload.get('bytesDone')}")
                            elif etype == "ledger":
                                print(f"[events] ledger seq={payload.get('seq')} stage={payload.get('stage')}")
                        except Exception:
                            pass
        except Exception as e:
            print(f"[events] stream closed: {e}")

    events_thread = threading.Thread(target=_events_loop, daemon=True)
    events_thread.start()
    time.sleep(0.5)

    # ---- enqueue
    print("[mock] POST /enqueue")
    r = client.post("/enqueue", json={
        "jobId": "mock-job-1",
        "items": [{
            "itemId": "mock-item-1",
            "url": "https://cdn.example.com/v/mock.mp4",
            "namingHint": "mock video",
            "laneTag": "page-tapped",
            "priority": 50,
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    print(f"[mock] enqueue -> {r.status_code} {r.json().get('status')} duplicate={r.json().get('duplicate')}")

    # ---- 5 fake chunks
    CHUNK = 256 * 1024
    for i in range(5):
        r = client.post(f"/chunk/mock-item-1/{i}", content=b"m" * CHUNK)
        print(f"[mock] chunk {i} -> {r.status_code} bytesWritten={r.json().get('bytesWritten')}")

    # ---- resume drill
    print("[mock] POST /chunk-resume (resume drill)")
    r = client.post("/chunk-resume", json={"type": "CHUNK_RESUME", "itemId": "mock-item-1"})
    body = r.json()
    print(f"[mock] resume -> bytesWritten={body.get('bytesWritten')}")
    expected = 5 * CHUNK
    if body.get("bytesWritten") != expected:
        print(f"[mock] FAIL - resume reported {body.get('bytesWritten')}, expected {expected}")
        stop_events.set()
        hub.kill()
        return 1

    # ---- complete
    print("[mock] POST /command {type:complete}")
    r = client.post("/command", json={"type": "complete", "itemId": "mock-item-1"})
    print(f"[mock] complete -> {r.status_code} state={r.json().get('state')} checksum={r.json().get('checksum', '')[:40]}...")

    # ---- verify the events stream carried the complete status
    time.sleep(1.0)
    stop_events.set()
    events_thread.join(timeout=5)
    states = [e.get("state") for e in events_seen if e.get("type") == "status"]
    print(f"[events] {len(events_seen)} events received, states seen: {sorted(set(states))}")

    if "complete" not in states:
        print("[mock] FAIL - complete status never arrived on the stream")
        hub.kill()
        return 1

    # ---- cleanup
    hub.kill()
    try:
        hub.wait(timeout=10)
    except Exception:
        pass

    if not args.keep:
        shutil.rmtree(tmp, ignore_errors=True)

    print("[mock] PASS - transport green (enqueue -> 5 chunks -> resume -> complete)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
