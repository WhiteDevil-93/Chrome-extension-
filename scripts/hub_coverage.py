#!/usr/bin/env python
"""Hub + disk coverage audit: what the library actually holds, by the hub's own rows.

Run from the hub/ directory (config.json lives there):
    cd hub && C:/Python314/python.exe ../scripts/hub_coverage.py
    ... --match justthegays --floor 1048576 --jsonl ../redteam/coverage.jsonl

Why this exists: "is every video in the completed tabs downloaded" cannot be
answered by a crawl's queued count (a queued row can die as a 410), nor by the
index's status field (a `complete` row whose file is 101 KB is a preview, not a
film). The only answer that holds is the hub's row list joined to os.path.getsize
against the preview floor the extension uses (LIBRARY_PREVIEW_FLOOR_BYTES = 1 MiB,
background.js). This script is that join.
"""
import argparse
import json
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hub_recent import hub_config, hub_jobs  # noqa: E402

FLOOR_DEFAULT = 1048576  # LIBRARY_PREVIEW_FLOOR_BYTES, background.js:1420


def human(num):
    for unit, size in (("GiB", 1 << 30), ("MiB", 1 << 20), ("KiB", 1 << 10)):
        if num >= size:
            return "%.1f %s" % (num / size, unit)
    return "%d B" % num


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--match", default="", help="substring filter on url")
    parser.add_argument("--floor", type=int, default=FLOOR_DEFAULT)
    parser.add_argument("--jsonl", default="", help="write one row per complete item")
    parser.add_argument("--show", type=int, default=8, help="how many oddities to print")
    args = parser.parse_args()

    cfg, root = hub_config()
    jobs, base = hub_jobs(cfg, root)
    root = cfg.get("root_dir") or root
    if args.match:
        jobs = [j for j in jobs if args.match in (j.get("url") or "")]

    statuses = Counter(j.get("status") for j in jobs)
    failures = Counter("%s/%s" % (j.get("errorClass"), j.get("errorCode"))
                       for j in jobs if j.get("status") == "failed")
    hosts = Counter()
    for job in jobs:
        url = job.get("url") or ""
        hosts[url.split("/")[2] if "//" in url else "?"] += 1

    complete = [j for j in jobs if j.get("status") == "complete"]
    missing = []
    small = []
    total_bytes = 0
    rows = []
    for job in complete:
        path = job.get("output") or ""
        if path and not os.path.isabs(path):
            path = os.path.join(root, path)
        size = None
        if path and os.path.exists(path):
            try:
                size = os.path.getsize(path)
            except OSError:
                size = None
        if size is None:
            missing.append((job, path))
        else:
            total_bytes += size
            if size < args.floor:
                small.append((job, path, size))
        rows.append({"itemId": job.get("itemId"), "url": job.get("url"),
                     "output": path, "bytes": size, "lane": job.get("lane"),
                     "engine": job.get("engine"), "finalName": job.get("finalName")})

    print("hub coverage | hub %s | root %s | rows %d" % (base, root, len(jobs)))
    print("statuses: %s" % json.dumps(dict(statuses), sort_keys=True))
    print("complete with a file on disk: %d of %d | missing %d"
          % (len(complete) - len(missing), len(complete), len(missing)))
    print("bytes on disk (complete rows): %s" % human(total_bytes))
    print("under the %s preview floor: %d %s"
          % (human(args.floor), len(small),
             [ "%s (%s)" % (os.path.basename(p or "?"), human(s)) for _j, p, s in small[:args.show] ]))
    if missing:
        print("missing files: %d, e.g. %s" % (len(missing), missing[0][1] or missing[0][0].get("url")))
    print("failures by class: %s" % json.dumps(dict(failures.most_common(12)), sort_keys=True))
    print("hosts: %s" % json.dumps(dict(hosts.most_common(8)), sort_keys=True))

    if args.jsonl:
        with open(args.jsonl, "w", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")
        print("wrote %d rows -> %s" % (len(rows), args.jsonl))


if __name__ == "__main__":
    main()
