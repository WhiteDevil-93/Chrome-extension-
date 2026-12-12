#!/usr/bin/env python3
"""Audit a built zip for entry-level ambiguity.

Duplicate names, case-only collisions, traversal, absolute paths and symlink
entries all install differently depending on who unzips it. A pack that passes
here is at least unambiguous.

Usage: python scripts/zip_audit.py <archive.zip>
"""
from __future__ import annotations

import stat
import sys
import zipfile
from collections import Counter


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: zip_audit.py <archive.zip>")
        return 2
    path = sys.argv[1]
    problems = 0

    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        counts = Counter(names)
        for name, n in counts.items():
            if n > 1:
                problems += 1
                print(f"DUPLICATE {name} x{n}")

        lower: dict[str, str] = {}
        for name in names:
            key = name.lower()
            if key in lower and lower[key] != name:
                problems += 1
                print(f"CASE COLLISION {lower[key]} ~ {name}")
            lower.setdefault(key, name)

        for name in names:
            if name.startswith("/"):
                problems += 1
                print(f"ABSOLUTE {name}")
            if ".." in name.split("/"):
                problems += 1
                print(f"TRAVERSAL {name}")
            if name.startswith("__MACOSX/"):
                problems += 1
                print(f"METADATA {name}")

        for info in z.infolist():
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode):
                problems += 1
                print(f"SYMLINK {info.filename}")

        print(f"{len(names)} entries, {problems} problem(s)")
    return 0 if problems == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
