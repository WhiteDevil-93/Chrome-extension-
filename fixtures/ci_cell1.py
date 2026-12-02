#!/usr/bin/env python3
"""CI smoke cell 1: challenge -> POST to the docker fixture -> parse_license.

Runs on the CI host (needs only `cryptography`), no pywidevine. Signs a
challenge with the supplied device, POSTs it to the fixture's /no_auth, and
verifies the answer with the harness's own pure-Python parse_license — the
same verification the extension path performs.

Usage: python fixtures/ci_cell1.py <device.wvd> [http://127.0.0.1:14435/no_auth]
Exits 0 on pass, non-zero otherwise.
"""
from __future__ import annotations

import sys
import urllib.error
import urllib.request
from pathlib import Path
from uuid import UUID

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "native-host"))

def world_stamp() -> str:
    """The commit this checkout is at, plus dirtiness. Printed at boot so an

    anomalous result self-attributes: two checkouts and several agent runtimes
    shared one share during development, and a stale writer was invisible until
    a test failed. A log line naming the world answers the first forensic
    question before archaeology starts.
    """
    import subprocess
    root = HERE.parent
    try:
        head = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=root,
                              capture_output=True, text=True, timeout=5)
        dirty = subprocess.run(["git", "status", "--porcelain"], cwd=root,
                               capture_output=True, text=True, timeout=5)
        if head.returncode == 0:
            commit = head.stdout.strip() or "unknown"
            state = "yes" if dirty.stdout.strip() else "no"
            return f"world={commit} dirty={state}"
    except Exception:
        pass
    return "world=unknown dirty=unknown"

import widevine as w  # noqa: E402

WIDEVINE_SYSTEM_ID = UUID("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")
KID = UUID("00112233-4455-6677-8899-aabbccddeeff")


def main() -> int:
    device_path = Path(sys.argv[1])
    url = sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:14435/no_auth"

    device = w.load_device(str(device_path))
    print(f"cell1: {world_stamp()} device={device_path.name}")

    # WidevinePsshData { pssh_data:1, kids:2, common_data:3 }
    pssh_data = (
        w.enc_len(1, WIDEVINE_SYSTEM_ID.bytes)
        + w.enc_len(2, KID.bytes)
        + w.enc_len(3, b"")
    )
    challenge, contexts = w.build_challenge(device, pssh_data)

    req = urllib.request.Request(url, data=challenge, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            status, body = resp.status, resp.read()
    except urllib.error.HTTPError as e:
        print(f"FAIL: fixture answered {e.code}: {e.read()[:120]!r}")
        return 1
    if status != 200:
        print(f"FAIL: expected 200, got {status}")
        return 1

    keys = w.parse_license(body, device, contexts)
    content = [k for k in keys if k.get("type", "CONTENT") == "CONTENT"]
    ok = bool(content) and all(
        len(k["kid"]) == 32 and len(k["key"]) == 32 for k in content
    )
    print(
        f"cell1: status={status} licence={len(body)}B "
        f"content_keys={len(content)} kid_match="
        f"{any(k['kid'].upper() == KID.hex.upper() for k in content)}"
    )
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
