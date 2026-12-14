#!/usr/bin/env python
"""Hub readback: jobs created in the last N minutes, with output path and size.

Run from the hub/ directory (config.json lives there):
    cd hub && C:/Python314/python.exe ../scripts/hub_recent.py --minutes 25
    ... --match justthegays --sizes

Why this exists: the live proof scripts buffer their stdout behind `tail`, so a
run in flight gives no progress signal. This reads the hub's own view of the
world instead, which is the thing that actually has to be true.
"""
import argparse
import calendar
import json
import os
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + "/hub")
sys.path.insert(0, ".")


def hub_config():
    for candidate in ("config.json", "hub/config.json"):
        if os.path.exists(candidate):
            with open(candidate, encoding="utf-8") as handle:
                return json.load(handle), os.path.dirname(os.path.abspath(candidate))
    raise SystemExit("no config.json found; run from the hub/ directory")


def hub_jobs(cfg, root):
    try:
        from hub.desktop_app import read_hub_token
        token = read_hub_token(cfg)
    except Exception as exc:  # noqa: BLE001 - report, do not die silently
        raise SystemExit("token read failed: %r" % (exc,))
    base = "http://127.0.0.1:%d" % int(cfg.get("port", 18790))
    request = urllib.request.Request(
        base + "/api/jobs?limit=5000",
        headers={"Authorization": "Bearer " + token, "Origin": base},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        payload = json.loads(response.read().decode())
    if isinstance(payload, dict):
        payload = payload.get("jobs") or payload.get("items") or []
    return payload, base


def as_epoch(job):
    """Hub records carry createdAt/updatedAt as UTC 'YYYY-MM-DDTHH:MM:SSZ'.

    Parsing must stay in UTC - the hub writes Z, the box is Africa/Johannesburg.
    """
    for key in ("createdAt", "updatedAt", "created", "created_at"):
        value = job.get(key)
        if isinstance(value, (int, float)) and value > 1_000_000_000:
            return float(value) / 1000.0 if value > 1e11 else float(value)
        if isinstance(value, str) and value:
            text = value.replace("Z", "").split(".")[0][:19]
            try:
                parsed = time.strptime(text, "%Y-%m-%dT%H:%M:%S")
                return calendar.timegm(parsed)
            except ValueError:
                continue
    return 0.0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--minutes", type=float, default=25.0)
    parser.add_argument("--match", default="", help="substring filter on url")
    parser.add_argument("--limit", type=int, default=20)
    parser.add_argument("--sizes", action="store_true", help="stat the output file")
    parser.add_argument("--root", default="", help="download root for --sizes")
    args = parser.parse_args()

    cfg, root = hub_config()
    jobs, base = hub_jobs(cfg, root)
    root = args.root or cfg.get("root_dir") or root
    now = time.time()
    recent = [j for j in jobs if (now - as_epoch(j)) < args.minutes * 60]
    if args.match:
        recent = [j for j in recent if args.match in (j.get("url") or "")]
    # The hub returns newest-first; sort explicitly so the print below is newest-first too.
    recent.sort(key=as_epoch, reverse=True)

    statuses = {}
    for job in recent:
        statuses[job.get("status")] = statuses.get(job.get("status"), 0) + 1
    print("total jobs %d | hub %s | last %.0f min: %d %s"
          % (len(jobs), base, args.minutes, len(recent),
             json.dumps(statuses, sort_keys=True)))

    for job in recent[:args.limit]:
        age_min = (now - as_epoch(job)) / 60.0
        line = "%6.0fm %-10s %s | %s" % (
            age_min,
            job.get("status"),
            (job.get("url") or "")[:68],
            (job.get("output") or job.get("finalName") or "")[:52],
        )
        note = job.get("errorCode") or job.get("error") or job.get("reason") or ""
        if job.get("errorClass") and job.get("errorCode"):
            note = "%s: %s" % (job.get("errorClass"), job.get("errorCode"))
        if note:
            line += " | " + str(note)[:44]
        if args.sizes:
            path = job.get("output") or job.get("path") or ""
            if path and not os.path.isabs(path):
                path = os.path.join(root, path)
            if path and os.path.exists(path):
                line += " | %d B" % os.path.getsize(path)
                if path.endswith(".part"):
                    line += " (part)"
            else:
                line += " | MISSING"
        print(line)


if __name__ == "__main__":
    main()
