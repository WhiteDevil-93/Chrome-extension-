#!/usr/bin/env python3
"""Delegate whole queued jobs from the laptop hub to the desktop hub."""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import keyring

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "hub"))
from hub.cli import get  # noqa: E402
from hub.lanes.widepipe_segments import looks_like_manifest  # noqa: E402

ITEM_FIELDS = (
    "itemId", "url", "urls", "namingHint", "referer", "cookies", "metadata",
    "headers", "proxy", "laneTag", "ttlEstimate", "priority", "pageUrl",
    "parentItem", "totalBytes",
)


def post(base: str, token: str, path: str, payload: dict, timeout: float = 20):
    request = urllib.request.Request(
        base + path,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw, status = response.read(), response.status
    except urllib.error.HTTPError as exc:
        raw, status = exc.read(), exc.code
    except (urllib.error.URLError, OSError):
        return 0, {}
    try:
        return status, json.loads(raw.decode("utf-8") or "{}")
    except (ValueError, UnicodeDecodeError):
        return status, {}


def delegate(laptop: str, desktop: str, count: int, dry_run: bool = False) -> int:
    laptop_token = keyring.get_password("ablierated-hub", "token")
    desktop_token = keyring.get_password("ablierated-desktop-hub", "token")
    if not laptop_token or not desktop_token:
        print("missing hub credential in the OS credential store")
        return 0
    status, summary = get(desktop, desktop_token, "/api/summary", timeout=20)
    if status != 200:
        print(f"desktop summary failed: HTTP {status}")
        return 0
    reserve = summary.get("resourceReserve") or {}
    if reserve.get("enabled") and not reserve.get("allowed", False):
        print("desktop reserve holds: " + ", ".join(reserve.get("reasons") or [])
              + f" (RAM free {reserve.get('ramFreeGB')} GB; VRAM free {reserve.get('vramFreeGB')} GB)")
        return 0
    capacity = max(0, int(summary.get("maxWorkers") or 1)
                   - int(summary.get("activeBacklog") or 0))
    count = min(count, capacity)
    if count == 0:
        print("desktop pool full")
        return 0
    status, rows = get(laptop, laptop_token, f"/api/jobs?status=queued&limit={count}", timeout=20)
    if status != 200 or not isinstance(rows, list):
        print(f"laptop queue read failed: HTTP {status}")
        return 0
    if len(rows) < count:
        wanted = count - len(rows)
        status, expired = get(laptop, laptop_token,
                              f"/api/jobs?status=expired&limit={wanted}", timeout=20)
        if status != 200 or not isinstance(expired, list):
            print(f"laptop expired read failed: HTTP {status}")
            return 0
        rows = rows + expired
    candidates = [row for row in rows
                  if str(row.get("laneTag") or row.get("lane") or "").lower() != "widepipe"
                  and not looks_like_manifest(str(row.get("url") or ""))][:count]
    print(f"desktop reserve open; {len(candidates)} queued candidate(s)")
    if dry_run:
        return 0
    moved = 0
    for row in candidates:
        item_id = str(row.get("itemId") or "")
        status, held = post(laptop, laptop_token, "/api/delegate",
                            {"itemId": item_id, "target": "desktop"})
        if status != 200:
            print(f"hold refused for {item_id}: HTTP {status} {held.get('code', '')}")
            continue
        item = {key: held["item"].get(key) for key in ITEM_FIELDS if held["item"].get(key) is not None}
        if str(row.get("status") or "") == "expired":
            item["metadata"] = dict(item.get("metadata") or {})
            item["metadata"]["delegatePreviousStatus"] = "expired"
            if not item.get("referer") and held["item"].get("pageUrl"):
                item["referer"] = held["item"]["pageUrl"]
        item["proxy"] = "127.0.0.1:9050"
        payload = {
            "jobId": str(row.get("jobId") or f"desktop-{item_id}"),
            "items": [item],
            "source": "desktop-delegate",
        }
        status, answer = post(desktop, desktop_token, "/enqueue", payload, timeout=30)
        if status != 200:
            release_status, _ = post(laptop, laptop_token, "/api/delegate/release",
                                     {"itemId": item_id,
                                      "previousStatus": held.get("previousStatus") or "queued"})
            print(f"desktop enqueue refused for {item_id}: HTTP {status}; "
                  f"laptop release HTTP {release_status}")
            continue
        moved += 1
        print(f"delegated {item_id}")
    return moved


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=1, choices=range(1, 9), metavar="1-8")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--laptop", default="http://127.0.0.1:18790")
    parser.add_argument("--desktop", default="http://127.0.0.1:18791")
    parser.add_argument("--watch", type=int, default=0, metavar="SECONDS",
                        help="delegate whenever capacity opens, at least every 5 seconds")
    args = parser.parse_args()
    if args.watch:
        if args.watch < 5:
            parser.error("--watch must be at least 5 seconds")
        while True:
            delegate(args.laptop, args.desktop, args.count, args.dry_run)
            time.sleep(args.watch)
    if args.dry_run:
        return 0
    return 0 if delegate(args.laptop, args.desktop, args.count) else 1


if __name__ == "__main__":
    raise SystemExit(main())
