#!/usr/bin/env python3
"""Session gate check for the licence fixture (REQUIRE_SESSION=1).

Four cases against a locally spawned fixture, all loopback and synthetic:
missing, wrong, expired and valid. The three denials must answer 401 with a
JSON body and **zero licence bytes**; the valid case must answer 200 and parse
through the same pure-Python verifier the extension path uses.

Exits 0 when all four behave, non-zero otherwise.

Usage: python fixtures/session_gate_check.py [device.wvd]
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from uuid import UUID

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.append(str(ROOT / "native-host"))

import widevine as w  # noqa: E402

WIDEVINE_SYSTEM_ID = UUID("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")
KID = UUID("00112233-4455-6677-8899-aabbccddeeff")

cases = []


def check(name: str, cond: bool, obs: str) -> None:
    cases.append((name, cond))
    print(f'{"PASS" if cond else "FAIL"}: {name} | OBS: {obs}')


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def post(url: str, body: bytes, token: str | None):
    req = urllib.request.Request(url, data=body, method="POST")
    if token is not None:
        req.add_header("X-Fixture-Session", token)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def main() -> int:
    default_keys = Path(os.environ.get("ABLIERATED_KEYS_DIR") or ROOT / "keys")
    # CI mounts only the synthetic device (keys/ is git-ignored); fall back to
    # the committed one so the owner works on a fresh checkout too.
    candidates = ([Path(sys.argv[1])] if len(sys.argv) > 1 else [
        default_keys / "community-android-generic-L3.wvd",
        ROOT / "fixtures" / "ci-test-device.wvd",
    ])
    device_path = next((c for c in candidates if c.exists()), None)
    if device_path is None:
        print("no device blob at " + ", ".join(str(c) for c in candidates))
        return 2

    port = free_port()
    url = f"http://127.0.0.1:{port}/no_auth"
    proc = subprocess.Popen(
        [sys.executable, str(HERE / "licence_fixture.py"), "--port", str(port),
         "--require-session", "--session", "good", "--session", "expired:1"],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2):
                    break
            except Exception:
                time.sleep(0.2)
        else:
            print("fixture did not come up")
            return 2

        device = w.load_device(str(device_path))
        pssh_data = (
            w.enc_len(1, WIDEVINE_SYSTEM_ID.bytes)
            + w.enc_len(2, KID.bytes)
            + w.enc_len(3, b"")
        )
        challenge, contexts = w.build_challenge(device, pssh_data)

        # -- the three denials: 401, JSON body, and no licence bytes
        for label, token in (("missing session", None), ("wrong session", "wrong-token"),
                             ("expired session", "expired")):
            status, body = post(url, challenge, token)
            try:
                parsed = json.loads(body)
                is_json = parsed.get("status") == "401"
            except Exception:
                is_json = False
            check(f"{label} -> 401", status == 401, f"status={status} body={body[:60]!r}")
            check(f"{label} -> JSON, not a licence",
                  is_json and len(body) < 200, f"json={is_json} bytes={len(body)}")

        # -- the valid case: 200 and a parseable licence
        status, body = post(url, challenge, "good")
        check("valid session -> 200", status == 200, f"status={status} bytes={len(body)}")
        try:
            keys = w.parse_license(body, device, contexts)
            content = [k for k in keys if k.get("type", "CONTENT") == "CONTENT"]
            ok = bool(content)
            obs = f"keys={len(keys)} content={len(content)}"
        except Exception as exc:  # noqa: BLE001 - report, do not raise
            ok = False
            obs = f"parse failed: {exc}"
        check("valid session -> parseable licence", ok, obs)

        failed = [n for n, c in cases if not c]
        print(f"\n{len(cases) - len(failed)}/{len(cases)} checks passed")
        return 0 if not failed else 1
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    sys.exit(main())
