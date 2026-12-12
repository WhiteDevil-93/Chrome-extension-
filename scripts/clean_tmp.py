"""List or remove repository-local .tmp-* working directories."""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def directory_size(path: Path) -> int:
    total = 0
    for entry in path.rglob("*"):
        if entry.is_file() and not entry.is_symlink():
            try:
                total += entry.stat().st_size
            except OSError:
                pass
    return total


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="delete the listed directories")
    args = parser.parse_args()
    targets = sorted(path for path in ROOT.glob(".tmp-*") if path.is_dir())
    if not targets:
        print("No .tmp-* working directories found")
        return 0
    for target in targets:
        resolved = target.resolve()
        if resolved.parent != ROOT or target.is_symlink():
            raise SystemExit(f"Refusing non-directory or linked cleanup target: {target}")
        size = directory_size(target)
        print(f"{'DELETE' if args.apply else 'WOULD DELETE'} {target.name}: {size / 1024 / 1024:.1f} MiB")
        if args.apply:
            shutil.rmtree(target)
    if not args.apply:
        print("Dry run only; use npm run clean-tmp -- --apply to delete these directories")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
