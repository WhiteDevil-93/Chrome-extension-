#!/usr/bin/env python3
"""Canary scan for secrets in secondary artifacts.

Primary routes are covered elsewhere (the jar test, the log redaction test).
What leaks in practice is the *byproduct*: host logs, hub logs, exported rows,
downloaded metadata, a zip. This plants canaries into text artifacts, scans for
real secret values plus the canaries, and fails on any hit.

Usage:
  python scripts/artifact_scan.py            # scan
  python scripts/artifact_scan.py --plant    # plant canaries, scan, report
  python scripts/artifact_scan.py --clean    # remove canaries
  python scripts/artifact_scan.py --bundle DIR   # copy hits + inventory to DIR (outside the repo)

Secret sources (first found wins, values never printed):
  native-host/host-launcher.log, hub/config.json, A:/rt-harness/lab.env, env
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MARK = "CANARY-"

# artifacts that get shipped or handed to the operator
TARGETS = [
    "native-host/host-launcher.log",
    "native-host/host-stderr.log",
    "native-host/library-target.txt",
    "hub/hub-18790.log",
    "hub/hub-18830.log",
    "media-out/batch-2026-12-09.jsonl",
]

SECRET_PATTERNS = [
    re.compile(r"[A-Za-z0-9_\-]{32,64}"),          # token-ish runs
]


def secrets() -> dict[str, str]:
    found: dict[str, str] = {}
    cfg = ROOT / "hub" / "config.json"
    if cfg.exists():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8"))
            for key in ("token", "hub_token", "admin_token"):
                if isinstance(data.get(key), str):
                    found[f"hub.{key}"] = data[key]
        except Exception:
            pass
    lab = Path("A:/rt-harness/lab.env")
    if lab.exists():
        for line in lab.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                if k.strip().startswith("LAB_") and len(v.strip()) >= 8:
                    found[k.strip()] = v.strip()
    for k in ("HONCHO_API_KEY", "OPENAI_API_KEY", "RUNPOD_Q6_API_KEY"):
        if os.environ.get(k):
            found[k] = os.environ[k]
    return found


def existing() -> list[Path]:
    return [ROOT / t for t in TARGETS if (ROOT / t).is_file()]


def plant() -> list[Path]:
    touched = []
    for path in existing():
        if path.suffix == ".zip":
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        if MARK in text:
            continue
        canary = f"\n{MARK}{hashlib.sha256(str(path).encode()).hexdigest()[:16]}=planted\n"
        path.write_text(text + canary, encoding="utf-8")
        touched.append(path)
    return touched


def clean() -> None:
    for path in existing():
        if path.suffix == ".zip":
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        new = re.sub(rf"\n{MARK}[0-9a-f]+=planted\n", "", text)
        if new != text:
            path.write_text(new, encoding="utf-8")


def worth_matching(name: str, value: str) -> bool:
    # a bare domain is not a secret; a token is
    if len(value) < 12:
        return False
    if name.endswith("DOMAIN") or name.endswith("_URL"):
        return False
    return True


def scan(values: dict[str, str]) -> list[dict]:
    hits: list[dict] = []
    for path in existing():
        text = path.read_text(encoding="utf-8", errors="replace")
        rel = path.relative_to(ROOT).as_posix()
        for name, secret in values.items():
            if worth_matching(name, secret) and secret in text:
                hits.append({"file": rel, "what": name})
        for canary in re.findall(rf"{MARK}[0-9a-f]+", text):
            hits.append({"file": rel, "what": "canary", "id": canary})
    return hits


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--plant", action="store_true")
    ap.add_argument("--clean", action="store_true")
    ap.add_argument("--bundle")
    args = ap.parse_args()

    if args.clean:
        clean()
        print("canaries removed")
        return 0

    planted = plant() if args.plant else []
    if args.plant:
        print(f"planted into {len(planted)} artifact(s)")

    values = secrets()
    hits = scan(values)

    if args.plant:
        clean()  # leave the tree as it was found
    files = existing()
    print(f"{len(files)} artifact(s), {len(values)} secret value(s)")
    for hit in hits:
        print(f"LEAK {hit['file']} :: {hit['what']}")

    if args.bundle:
        dest = Path(args.bundle)
        dest.mkdir(parents=True, exist_ok=True)
        for path in files:
            shutil.copy2(path, dest / path.name)
        (dest / "HITS.json").write_text(json.dumps(hits, indent=1) + "\n", encoding="utf-8")
        sums = []
        for path in sorted(dest.iterdir()):
            if path.name == "SHA256SUMS":
                continue
            sums.append(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}")
        (dest / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")
        print(f"bundle {dest}")

    return 0 if not hits else 1


if __name__ == "__main__":
    sys.exit(main())
