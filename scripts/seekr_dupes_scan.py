"""Read-only exact-duplicate scan of the download library, using Seekr's core.

Why this exists: the downloader's own dedupe is a URL/key index, not a content
index, so it cannot see two files that are the same bytes under different names
(the preview era left several of those). Seekr already owns content dedupe
(`seekr/core/exactdupes.py`, full SHA-256 gate, keeper + reclaimable), so the
library audit borrows it instead of writing a second deduper.

Nothing here writes, moves or deletes: the only side effect is the hash cache
file it optionally writes next to the report.

    C:/Python314/python.exe scripts/seekr_dupes_scan.py [ROOT] [--kinds video] [--json OUT]
"""

from __future__ import annotations

import json
import os
import sys
import time

SEEKR_ROOT = r"C:\Users\anon3\Seekr"
DEFAULT_ROOT = r"A:\Downloads\Ablierated"


def main(argv: list[str]) -> int:
    roots = [DEFAULT_ROOT]
    kinds: set[str] | None = None
    json_out: str | None = None
    rest = list(argv)
    if rest and not rest[0].startswith("--"):
        roots = [rest.pop(0)]
    while rest:
        flag = rest.pop(0)
        if flag == "--kinds" and rest:
            kinds = set(rest.pop(0).split(","))
        elif flag == "--json" and rest:
            json_out = rest.pop(0)

    if SEEKR_ROOT not in sys.path:
        sys.path.insert(0, SEEKR_ROOT)
    try:
        from seekr.core.duplicates import iter_media_files  # type: ignore
        from seekr.core.exactdupes import find_exact_duplicates  # type: ignore
    except Exception as error:  # noqa: BLE001 - the whole point is to report it
        print(f"seekr import failed: {error}")
        return 2

    wanted = kinds or {"video", "image", "audio"}
    started = time.time()
    files = list(iter_media_files(roots, kinds=wanted))
    walked = time.time() - started
    total_bytes = sum(f.size for f in files)
    print(f"root            {roots[0]}")
    print(f"media files     {len(files)} ({total_bytes / 1024 ** 3:.2f} GiB) in {walked:.1f} s")

    scan_started = time.time()
    groups = find_exact_duplicates(files)
    scanned = time.time() - scan_started
    reclaimable = sum(group.reclaimable for group in groups)
    print(f"exact groups    {len(groups)} ({reclaimable / 1024 ** 3:.2f} GiB reclaimable) "
          f"in {scanned:.1f} s")

    for group in groups[:15]:
        keeper = group.keeper
        print(f"  {group.size / 1024 ** 2:9.1f} MiB x {len(group.files)}  {os.path.basename(keeper.path)}")
        for extra in group.duplicates:
            print(f"      extra: {os.path.basename(extra.path)}")

    if json_out:
        payload = {
            "root": roots[0],
            "kinds": sorted(wanted),
            "files": len(files),
            "bytes": total_bytes,
            "walkSeconds": round(walked, 1),
            "hashSeconds": round(scanned, 1),
            "groups": [
                {
                    "size": group.size,
                    "sha256": group.sha256,
                    "reclaimable": group.reclaimable,
                    "keeper": group.keeper.path,
                    "extras": [f.path for f in group.duplicates],
                }
                for group in groups
            ],
        }
        with open(json_out, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=1)
        print(f"json            {json_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
