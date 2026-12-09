"""One-off library cleanup: rename mislabelled media, drop junk, dedupe.

Dry-run by default. `--apply` performs the moves/deletes and updates the hub
DB rows + `.metadata` sidecars so names and paths stay consistent.

What counts as junk (never media):
  * HTML pages (`<html` / `<!doctype`) — login/error pages saved as media;
  * HLS playlists (`#EXTM3U`) — manifests, not files;
  * zero-byte files and tiny `_TPL_` placeholders.

Media is sniffed, not trusted by suffix: an MP4 named `.php`/`.m3u8.m3u8` is
renamed to `.mp4`, a WebM to `.webm`, images to their real extension. Exact
duplicates are removed, keeping the best-named copy.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_LIBRARY = Path(r"A:\Downloads\Ablierated")
DB = ROOT / "hub" / "hub.db"
MEDIA_EXT = {".mp4", ".m4v", ".webm", ".mkv", ".mov", ".ts", ".m4s", ".jpg",
             ".jpeg", ".png", ".webp", ".gif", ".avif"}


def sniff(path: Path) -> str:
    try:
        with open(path, "rb") as handle:
            head = handle.read(512)
    except OSError:
        return "unknown"
    if len(head) >= 8 and head[4:8] in (b"ftyp", b"moov", b"mdat"):
        return "mp4"
    if head[:4] == b"\x1aE\xdf\xa3":
        return "webm"
    if head[:3] == b"\xff\xd8\xff":
        return "jpg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    text = head.decode("utf-8", "replace").lstrip().lower()
    if text.startswith("#extm3u"):
        return "hls"
    if text.startswith("<!doctype") or text.startswith("<html") or "<html" in text[:200]:
        return "html"
    if head[:1] == b"\x47":  # MPEG-TS sync byte
        return "ts"
    return "unknown"


def target_name(path: Path, kind: str) -> str:
    ext = {"mp4": ".mp4", "webm": ".webm", "jpg": ".jpg", "png": ".png",
           "webp": ".webp", "gif": ".gif", "ts": ".ts"}.get(kind)
    if not ext:
        return path.name
    stem = path.name
    counter = ""
    match = re.match(r"^(.*?)( \(\d+\))$", stem)
    if match:
        stem, counter = match.group(1), match.group(2)
    changed = True
    while changed:
        changed = False
        for old in (".m3u8", ".mpd", ".php", ".html", ".mp4", ".webm", ".ts",
                    ".jpg", ".jpeg", ".png", ".webp", ".gif"):
            if stem.lower().endswith(old):
                stem = stem[: -len(old)]
                changed = True
    return stem + counter + ext


def unique(path: Path, name: str) -> Path:
    candidate = path.with_name(name)
    n = 1
    while candidate.exists():
        n += 1
        candidate = path.with_name(f"{Path(name).stem} ({n}){Path(name).suffix}")
    return candidate


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def metadata_path(root: Path, media: Path) -> Path:
    return root / ".metadata" / (media.stem + ".json")


def rewrite_metadata(root: Path, old: Path, new: Path) -> None:
    old_meta = metadata_path(root, old)
    new_meta = metadata_path(root, new)
    if not old_meta.exists():
        return
    try:
        record = json.loads(old_meta.read_text(encoding="utf-8"))
    except Exception:
        record = {}
    record["savedPath"] = str(new)
    new_meta.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding="utf-8")
    if old_meta != new_meta:
        old_meta.unlink(missing_ok=True)


def update_db(renames: dict[str, Path], removals: dict[str, Path]) -> None:
    if not DB.exists():
        return
    conn = sqlite3.connect(DB)
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(items)")}
        def apply(old: str, new: Path) -> None:
            fields = {"finalName": new.name}
            if "output" in cols:
                fields["output"] = str(new)
            if "partPath" in cols:
                fields["partPath"] = str(new) + ".part"
            sets = ", ".join(f"{key}=?" for key in fields)
            conn.execute(f"UPDATE items SET {sets} WHERE finalName=?",
                         (*fields.values(), old))
        resolved: dict[str, Path] = {}
        for extra, keep in removals.items():
            seen = set()
            while keep.name in removals and keep.name not in seen:
                seen.add(keep.name)
                keep = removals[keep.name]
            resolved[extra] = keep
        for old, new in renames.items():
            apply(old, new)
        for old, keep in resolved.items():
            apply(old, keep)
        conn.commit()
    finally:
        conn.close()


def find_duplicates(paths: list[Path]) -> list[tuple[Path, Path, str]]:
    groups: dict[str, list[Path]] = defaultdict(list)
    for path in paths:
        if not path.exists():
            continue
        try:
            groups[digest(path)].append(path)
        except OSError:
            continue
    found: list[tuple[Path, Path, str]] = []
    for group in groups.values():
        if len(group) < 2:
            continue
        group.sort(key=lambda p: (bool(re.search(r" \(\d+\)$", p.stem)), p.stat().st_mtime))
        keep = group[0]
        for extra in group[1:]:
            found.append((extra, keep, f"identical to {keep.name}"))
    return found


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--library", default=str(DEFAULT_LIBRARY))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    root = Path(args.library)
    if not root.is_dir():
        print(f"not a directory: {root}", file=sys.stderr)
        return 2

    media: list[Path] = []
    junk: list[tuple[Path, str]] = []
    for base, dirs, names in os.walk(root):
        if Path(base) == root and ".metadata" in dirs:
            dirs.remove(".metadata")
        for name in names:
            path = Path(base) / name
            kind = sniff(path)
            size = path.stat().st_size
            if kind == "html":
                junk.append((path, "html page"))
            elif kind == "hls":
                junk.append((path, "HLS playlist"))
            elif size == 0:
                junk.append((path, "zero bytes"))
            elif "_TPL_" in name and size < 2048 and kind == "unknown":
                junk.append((path, "template placeholder"))
            elif kind in ("mp4", "webm", "jpg", "png", "webp", "gif", "ts"):
                media.append(path)
            elif size < 1024 and kind == "unknown":
                junk.append((path, "tiny unknown"))

    renames: dict[str, Path] = {}
    moves: list[tuple[Path, Path, str]] = []
    for path in media:
        kind = sniff(path)
        wanted = path.with_name(target_name(path, kind))
        if wanted != path:
            moves.append((path, wanted, f"{kind} misnamed as {path.suffix or '<none>'}"))

    duplicates = find_duplicates(media)

    print(f"library: {root}")
    print(f"junk: {len(junk)} files, {sum(p.stat().st_size for p, _ in junk)/1e6:.1f} MB")
    print(f"rename: {len(moves)} files")
    print(f"duplicates: {len(duplicates)} files, {sum(p.stat().st_size for p, _, _ in duplicates)/1e9:.2f} GB")
    for path, reason in junk[:10]:
        print(f"  JUNK  {reason:20} {path.relative_to(root)}")
    for old, new, reason in moves[:10]:
        print(f"  RENAME {old.relative_to(root)} -> {new.name} ({reason})")
    for extra, _keep, reason in duplicates[:10]:
        print(f"  DUPE  {extra.relative_to(root)} -> {reason}")

    if not args.apply:
        print("\nDry run. Re-run with --apply to perform.")
        return 0

    removed_names: dict[str, Path] = {}
    for path, _reason in junk:
        path.unlink(missing_ok=True)
        print(f"deleted junk {path.name}")

    for old, new, _reason in moves:
        if new.exists():
            new = unique(old.parent, new.name)
        old.rename(new)
        rewrite_metadata(root, old, new)
        renames[old.name] = new
        print(f"renamed {old.name} -> {new.name}")

    # Recompute after renames: the old paths may have moved.
    remaining = [m[1] for m in moves] + [p for p in media if p not in {m[0] for m in moves}]
    for extra, keep, _reason in find_duplicates(remaining):
        removed_names[extra.name] = keep
        extra.unlink(missing_ok=True)
        meta = metadata_path(root, extra)
        if meta.exists() and not metadata_path(root, keep).exists():
            rewrite_metadata(root, extra, keep)
        elif meta.exists():
            meta.unlink(missing_ok=True)
        print(f"deduped {extra.name} -> {keep.name}")

    update_db(renames, removed_names)

    metadata_dir = root / ".metadata"
    if metadata_dir.is_dir():
        for meta in metadata_dir.glob("*.json"):
            try:
                record = json.loads(meta.read_text(encoding="utf-8"))
            except Exception:
                continue
            saved = record.get("savedPath")
            if saved and not Path(saved).exists():
                meta.unlink(missing_ok=True)
                print(f"removed orphan metadata {meta.name}")

    for empty in ("PlacementCheck", "Downloads"):
        directory = root / empty
        if directory.is_dir() and not any(directory.iterdir()):
            directory.rmdir()
            print(f"removed empty dir {empty}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
