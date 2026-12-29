"""Find (and optionally quarantine) the abandoned .ts trash with Seekr's own core.

Why .ts is trash here: the downloader takes HLS/segmented sources, and a stream
that never finished leaves its transport-segment file behind with the extension's
own `[hash]` suffix on the name and no finished .mp4 beside it. Seekr already
classifies `.ts` as video (seekr/core/taxonomy.py VIDEO_EXT), so the sweep uses
Seekr's extension table rather than a hand-written list, and quarantines through
Seekr's SafeOps journal (%APPDATA%\\Seekr\\journal.sqlite) so the move is
undoable from Seekr's own History tab.

    C:/Python314/python.exe scripts/seekr_ts_scan.py                # census (dry)
    C:/Python314/python.exe scripts/seekr_ts_scan.py --apply        # quarantine
    C:/Python314/python.exe scripts/seekr_ts_scan.py --roots "A:\\Downloads" --apply

Nothing is deleted: quarantine moves the file to
%APPDATA%\\Seekr\\quarantine\\<op_id>\\<i>_<name> and journals it for undo.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from collections import Counter

SEEKR_ROOT = r"C:\Users\anon3\Seekr"
DEFAULT_ROOTS = [r"A:\Users\anon3\Videos"]
INDEX_DB = r"A:\NameIndex\index.sqlite"
JOURNAL = os.path.join(os.environ.get("APPDATA", r"C:\Users\anon3\AppData\Roaming"),
                       "Seekr", "journal.sqlite")


def walk_ts(roots: list[str]) -> list[str]:
    out: list[str] = []
    for root in roots:
        for dirpath, _dirnames, filenames in os.walk(root):
            for name in filenames:
                if os.path.splitext(name)[1].lower() == ".ts":
                    out.append(os.path.join(dirpath, name))
    out.sort()
    return out


def index_census(limit: int = 8) -> None:
    """What Seekr's own index says about .ts on this drive, for contrast only."""
    if not os.path.isfile(INDEX_DB):
        print(f"index           absent ({INDEX_DB})")
        return
    try:
        import sqlite3
        con = sqlite3.connect(f"file:{INDEX_DB}?mode=ro", uri=True, timeout=30)
        started = time.time()
        rows = list(con.execute("select path, size from files where ext='.ts'"))
        con.close()
    except Exception as error:  # noqa: BLE001 - the census is advisory
        print(f"index           unreadable: {error}")
        return
    outside = [p for p, _s in rows if not os.path.normpath(p).lower().startswith("a:\\downloads")]
    print(f"index .ts       {len(rows)} rows / {sum(int(s or 0) for _p, s in rows) / 1048576:.1f} MiB "
          f"in {time.time() - started:.1f} s | outside {DEFAULT_ROOTS}: {len(outside)}")
    # Where the untouched ones live decides whether this sweep is the whole story:
    # 164k .ts on a drive is an HLS segment archive, not failed-download trash.
    where: Counter = Counter()
    for path in outside:
        parts = os.path.normpath(path).split(os.sep)
        where[os.sep.join(parts[:4])] += 1
    for folder, count in where.most_common(limit):
        print(f"                 {count:7d} outside sweep: {folder[:88]}")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--roots", default=",".join(DEFAULT_ROOTS),
                        help="comma-separated folders to sweep (default A:\\Downloads)")
    parser.add_argument("--apply", action="store_true",
                        help="quarantine the sweep through Seekr's SafeOps journal")
    parser.add_argument("--note", default="seekr ts sweep: abandoned HLS segments")
    args = parser.parse_args(argv)

    if SEEKR_ROOT not in sys.path:
        sys.path.insert(0, SEEKR_ROOT)
    try:
        from seekr.core.safeops import SafeOps  # type: ignore
    except Exception as error:  # noqa: BLE001
        print(f"seekr import failed: {error}")
        return 2

    # Download folders are full of emoji and box-drawing characters (measured: a
    # filename with 👿 in it), and this script's stdout on Windows is cp1252 — a
    # plain print() of such a name aborts the whole census.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001 - only cosmetics if the stream refuses
        pass

    roots = [r.strip() for r in args.roots.split(",") if r.strip()]
    files = walk_ts(roots)
    sizes = [os.path.getsize(p) for p in files]
    total = sum(sizes)
    print(f"roots           {', '.join(roots)}")
    print(f"journal         {JOURNAL}")
    print(f".ts files       {len(files)} / {total / 1048576:.1f} MiB "
          f"(zero-byte {sum(1 for s in sizes if s == 0)}, largest {max(sizes) / 1048576:.1f} MiB)"
          if files else ".ts files       0")
    per_folder: Counter = Counter(os.path.dirname(p) for p in files)
    for folder, count in per_folder.most_common(10):
        print(f"  {count:4d}  {folder}")
    for path, size in list(zip(files, sizes))[:10]:
        print(f"       {size / 1024:9.1f} KiB  {os.path.basename(path)[:88]}")
    index_census()

    if not files:
        print("verdict         nothing to quarantine")
        return 0

    safeops = SafeOps(JOURNAL)
    try:
        plan = safeops.plan_delete(files)
        print(f"plan            {len(plan.entries)} entries / "
              f"{sum(e.size for e in plan.entries) / 1048576:.1f} MiB, errors {len(plan.errors)}")
        for path, reason in plan.errors[:5]:
            print(f"  plan error    {path} :: {reason}")
        if not args.apply:
            print("verdict         DRY RUN — pass --apply to quarantine through SafeOps")
            return 0
        result = safeops.execute(plan, mode="quarantine", note=args.note)
    finally:
        safeops.close()

    print(f"op_id           {result['op_id']} ({result['mode']}, {result['status']})")
    print(f"quarantined     {len(result['deleted'])} files -> "
          f"{os.path.join(os.path.dirname(JOURNAL), 'quarantine', str(result['op_id']))}")
    for path, reason in result["errors"][:8]:
        print(f"  error/refused {os.path.basename(path)[:70]} :: {reason}")
    print(f"undo            Seekr History tab -> op {result['op_id']} -> Undo "
          f"(SafeOps.undo({result['op_id']}))")
    return 0 if not result["errors"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
