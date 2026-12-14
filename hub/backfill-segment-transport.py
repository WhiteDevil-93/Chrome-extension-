"""RT-SEGMENT data hygiene: relabel the live hub's mislabelled segment deaths.

RT-4XX did the same job one layer up (45 rows). The widepipe segment path filed
every mid-body socket break as `engine-failed`, which is wrong twice over on this
machine — config.widepipe.enabled=false means there is no engine to fail — and
the hub's Failed card then pointed at the decrypting engine for a fault of the
exit. RT-SEGMENT fixed the code for new failures; this moves the existing rows so
the card tells the truth today, without waiting for the restart window.

Dry run by default. `--apply` writes. Idempotent: the second pass finds nothing,
because the predicate reads the CODE and the code is untouched.

Reads and writes the LIVE hub.db (A:/ablierated-media-downloader/hub/hub.db) while
the hub is up. Terminal rows are not rewritten by the running hub unless they are
retried, so the write sticks; `/api/jobs` reads the db per request, so the console
picks the new label up on the next refresh.
"""

import argparse
import re
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import requests.exceptions as rexc                       # noqa: E402
from hub.lanes.widepipe_segments import (                # noqa: E402
    TRANSPORT_ERROR_NAMES,
    _is_transport_error,
)

DB = Path(__file__).resolve().parent / "hub.db"

# The stored fact is a STRING ("segment fetch: ConnectionError: ..."), so the
# predicate cannot see a class. This table exists only to hand _is_transport_error
# a real instance; the rule itself stays in the lane module, not here.
CLASSES = {}
for _name in ("ConnectionError", "ChunkedEncodingError", "SSLError", "ReadTimeout",
              "ConnectTimeout", "Timeout", "ProxyError", "RequestException"):
    _cls = getattr(rexc, _name, None)
    if isinstance(_cls, type):
        CLASSES[_name] = _cls
for _name, _cls in (("ConnectionResetError", ConnectionResetError),
                    ("ConnectionAbortedError", ConnectionAbortedError),
                    ("OSError", OSError)):
    CLASSES[_name] = _cls
for _name in TRANSPORT_ERROR_NAMES:           # urllib3's ProtocolError et al.
    CLASSES.setdefault(_name, Exception)

SEGMENT_CODE_RE = re.compile(r"^segment fetch: ([A-Za-z_][A-Za-z0-9_]*):")


def transport_names():
    """Every name the lane module would call a dead connection."""
    return {name for name, cls in CLASSES.items() if _is_transport_error(cls("x"))}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="write the new label")
    parser.add_argument("--db", default=str(DB))
    args = parser.parse_args()

    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    names = transport_names()
    rows = conn.execute(
        "select itemId, errorClass, errorCode from items "
        "where status='failed' and errorClass='engine-failed'").fetchall()

    move, keep = [], []
    for row in rows:
        match = SEGMENT_CODE_RE.search(row["errorCode"] or "")
        if match and match.group(1) in names:
            move.append((row["itemId"], match.group(1)))
        else:
            keep.append((row["itemId"], (row["errorCode"] or "")[:60]))

    print(f"engine-failed rows: {len(rows)}")
    print(f"named as a transport class the lane module recognises: {len(move)}")
    print(f"left alone: {len(keep)}")
    for item_id, name in move:
        print(f"  move  {item_id}  segment fetch: {name}: ... -> hub-offline")
    for item_id, code in keep:
        print(f"  keep  {item_id}  {code}")

    if not args.apply:
        print("dry run: nothing written (pass --apply)")
        return 0

    conn.executemany(
        "update items set errorClass='hub-offline' where itemId=? and status='failed' "
        "and errorClass='engine-failed'", [(item_id,) for item_id, _ in move])
    conn.commit()
    after = conn.execute(
        "select errorClass, count(*) from items where status='failed' "
        "group by errorClass order by 2 desc").fetchall()
    print("failed by class:", dict((r[0], r[1]) for r in after))
    conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
