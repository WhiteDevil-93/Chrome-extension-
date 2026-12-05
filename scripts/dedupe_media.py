#!/usr/bin/env python3
"""dedupe_media.py -- content-addressed dedupe and re-extension for a media dump.

Duplicates are decided by SHA-256 of the bytes, never by name. When several
copies are identical, the survivor is chosen deterministically:

  1. a name WITHOUT a " (n)" uniquifier suffix wins, because that is the
     original the browser-renaming piled copies onto;
  2. then the newest mtime, so the most recently written copy is kept;
  3. then the shortest name, then alphabetical order, for a stable result.

Renaming fixes files whose extension lies about their container (WebP bytes
stored as ".mp4"), which the downloader emitted before its content-type
mapping covered image types.

Exit codes: 0 success, 1 operational failure, 2 usage error.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from collections import defaultdict
from typing import Iterable

# Magic-byte -> canonical extension. Order matters: RIFF is checked for its
# WEBP/WAVE/AVI payload before the generic fallback.
MAGIC: list[tuple[bytes, int, str]] = [
    (b"\x89PNG\r\n\x1a\n", 0, ".png"),
    (b"\xff\xd8\xff", 0, ".jpg"),
    (b"GIF87a", 0, ".gif"),
    (b"GIF89a", 0, ".gif"),
    (b"\x1aE\xdf\xa3", 0, ".mkv"),
    (b"OggS", 0, ".ogg"),
    (b"fLaC", 0, ".flac"),
    (b"ID3", 0, ".mp3"),
    (b"\x00\x00\x01\xba", 0, ".mpg"),
    (b"\x00\x00\x01\x00", 0, ".ico"),
    (b"BM", 0, ".bmp"),
]

RIFF_SUBTYPES = {b"WEBP": ".webp", b"WAVE": ".wav", b"AVI ": ".avi"}

UNIQUIFIER = re.compile(r"^(?P<base>.+?) \((?P<n>\d+)\)(?P<ext>\.[A-Za-z0-9]{1,6})$")

# Extensions we are willing to re-label. A ".txt" holding PNG bytes is the
# operator's business, not ours.
RELABELABLE = {".mp4", ".webp", ".jpg", ".jpeg", ".png", ".gif", ".mkv", ".webm",
               ".mp3", ".m4a", ".wav", ".ogg", ".avif", ".heic", ".ts", ".m4v", ".mov"}


def sniff(path: str) -> str | None:
    """Return the canonical extension implied by the file's first bytes.

    Returns None when the container is not recognised, so an unknown file is
    never renamed on a guess.
    """
    try:
        with open(path, "rb") as handle:
            head = handle.read(16)
    except OSError:
        return None
    if len(head) < 12:
        return None
    if head[:4] == b"RIFF":
        return RIFF_SUBTYPES.get(head[8:12])
    if head[4:8] == b"ftyp":
        # ISO-BMFF: the brand at 8..12 separates the image and audio containers
        # from real video. Treating every ftyp as .mp4 relabels AVIF stills and
        # M4A audio as video, which then fails to play.
        brand = head[8:12]
        if brand in (b"avif", b"avis"):
            return ".avif"
        if brand in (b"heic", b"heix", b"mif1", b"msf1"):
            return ".heic"
        if brand in (b"M4A ", b"M4B ", b"mp42"):
            # mp42 is used for both; only trust it when there is no video track,
            # which a byte sniff cannot tell. Keep the safer video answer.
            return ".m4a" if brand in (b"M4A ", b"M4B ") else ".mp4"
        return ".mp4"
    if head[:3] == b"ID3":
        return ".mp3"
    if head[0] == 0xFF and len(head) > 1 and (head[1] & 0xE0) == 0xE0:
        return ".mp3"
    # "GIF89a" begins with 0x47, the byte an MPEG-TS packet syncs on, so the
    # GIF test has to come before the TS test or every GIF reads as transport
    # stream. Same trap as the extension's own looksLikeMediaPayload.
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    # A lone 0x47 proves nothing; require the next TS packet header at 188.
    if head[0] == 0x47:
        try:
            with open(path, "rb") as handle:
                handle.seek(188)
                return ".ts" if handle.read(1) == b"\x47" else None
        except OSError:
            return None
    for magic, offset, ext in MAGIC:
        if head[offset:offset + len(magic)] == magic:
            return ext
    return None


def sha256_file(path: str, chunk: int = 1 << 20) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            block = handle.read(chunk)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def survivor_key(item: tuple[str, os.stat_result]) -> tuple:
    """Sort key: lower is better. Drives which duplicate is kept."""
    name, stat = item
    has_suffix = 1 if UNIQUIFIER.match(os.path.basename(name)) else 0
    return (has_suffix, -stat.st_mtime, len(name), name)


def collect(root: str, min_size: int) -> dict[str, list[tuple[str, os.stat_result]]]:
    by_hash: dict[str, list[tuple[str, os.stat_result]]] = defaultdict(list)
    for entry in os.scandir(root):
        if not entry.is_file(follow_symlinks=False):
            continue
        try:
            stat = entry.stat(follow_symlinks=False)
        except OSError as error:
            print(f"warn: cannot stat {entry.name}: {error}", file=sys.stderr)
            continue
        if stat.st_size < min_size:
            continue
        try:
            by_hash[sha256_file(entry.path)].append((entry.name, stat))
        except OSError as error:
            print(f"warn: cannot hash {entry.name}: {error}", file=sys.stderr)
    return by_hash


def plan(by_hash, root: str, relabel: bool = True,
         strip_suffixes: bool = True) -> tuple[list[dict], list[dict]]:
    deletions: list[dict] = []
    renames: list[dict] = []
    for digest, items in by_hash.items():
        items.sort(key=survivor_key)
        keep = items[0][0]
        for name, stat in items[1:]:
            deletions.append({
                "hash": digest,
                "keep": keep,
                "delete": name,
                "bytes": stat.st_size,
            })
    doomed = {entry["delete"] for entry in deletions}
    kept = {entry["keep"] for entry in deletions}
    for entry in os.scandir(root):
        if not entry.is_file(follow_symlinks=False) or entry.name in doomed:
            continue
        ext = os.path.splitext(entry.name)[1].lower()
        new_name = entry.name
        relabelled = False

        # A surviving original that still reads "... (4).mp4" is misnamed: the
        # number only existed to dodge the collision we just removed.
        if strip_suffixes and entry.name in kept:
            match = UNIQUIFIER.match(entry.name)
            if match:
                plain = f"{match.group('base')}{match.group('ext')}"
                if not os.path.exists(os.path.join(root, plain)):
                    new_name = plain

        if relabel and ext in RELABELABLE:
            actual = sniff(entry.path)
            if actual and actual != os.path.splitext(new_name)[1].lower() and not (
                    actual == ".jpg" and ext == ".jpeg"):
                new_name = os.path.splitext(new_name)[0] + actual
                relabelled = True

        if new_name != entry.name:
            renames.append({
                "old": entry.name,
                "new": new_name,
                "from": ext,
                "to": os.path.splitext(new_name)[1].lower(),
                "relabel": relabelled,
            })
    return deletions, renames


def apply_plan(root: str, deletions: list[dict], renames: list[dict],
               trash: str | None) -> tuple[int, int, int, list[str]]:
    """Execute the plan. With `trash`, duplicates are moved rather than unlinked."""
    removed = 0
    freed = 0
    errors: list[str] = []
    if trash:
        try:
            os.makedirs(trash, exist_ok=True)
        except OSError as error:
            errors.append(f"create trash {trash}: {error}")
            trash = None

    for entry in deletions:
        path = os.path.join(root, entry["delete"])
        try:
            if trash:
                # M-87/M-111: the trash move is a replace onto a fresh name; the
                # trash dir is created per run, so a collision means the same
                # duplicate was already trashed — skip, do not clobber.
                dest = os.path.join(trash, entry["delete"])
                if os.path.exists(dest):
                    errors.append(f"delete {entry['delete']}: trash already holds it")
                    continue
                os.replace(path, dest)
            else:
                os.remove(path)
            removed += 1
            freed += entry["bytes"]
        except OSError as error:
            errors.append(f"delete {entry['delete']}: {error}")

    renamed = 0
    for entry in renames:
        target = os.path.join(root, entry["new"])
        source = os.path.join(root, entry["old"])
        # M-111: exists-then-rename races, and POSIX rename overwrites in silence.
        # Reserve the target exclusively: rename to a unique scratch name, then
        # link it into place — link fails when the target exists, and the source
        # goes back untouched.
        scratch = f"{target}.dedupe-{os.getpid()}"
        try:
            os.rename(source, scratch)
        except OSError as error:
            errors.append(f"rename {entry['old']}: {error}")
            continue
        try:
            os.link(scratch, target)
        except OSError:
            os.replace(scratch, source)
            errors.append(f"rename {entry['old']}: target exists ({entry['new']})")
            continue
        os.unlink(scratch)
        renamed += 1
    return removed, freed, renamed, errors


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Content-addressed dedupe + re-extension for a media folder.")
    parser.add_argument("root",
                        help="folder to process")
    parser.add_argument("--apply", action="store_true",
                        help="delete and rename for real; default is a dry run")
    parser.add_argument("--permanent", action="store_true",
                        help="with --apply, unlink duplicates instead of moving them "
                             "to <root>/.dedupe-trash (M-87: the trash is the default)")
    parser.add_argument("--no-relabel", action="store_true",
                        help="skip fixing extensions that lie about the container")
    parser.add_argument("--min-size", type=int, default=1,
                        help="ignore files smaller than this many bytes")
    parser.add_argument("--json", metavar="PATH",
                        help="write the full plan to this file for review")
    parser.add_argument("--trash", metavar="DIR",
                        help="move duplicates here instead of unlinking them; "
                             "default <root>/.dedupe-trash (M-87: unlinking is "
                             "only what --permanent asks for)")
    parser.add_argument("--keep-suffixes", action="store_true",
                        help='do not strip a " (n)" suffix from surviving originals')
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(list(argv) if argv is not None else None)

    # A media folder is full of emoji, curly quotes and non-Latin titles. The
    # Windows console defaults to cp1252, where printing one of those raises
    # UnicodeEncodeError and aborts the run mid-plan. Backslash-replace keeps
    # the output readable instead of dying on it.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
            except (ValueError, OSError):
                pass

    root = os.path.abspath(args.root)
    if not os.path.isdir(root):
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2

    by_hash = collect(root, args.min_size)
    total = sum(len(v) for v in by_hash.values())
    deletions, renames = plan(by_hash, root, relabel=not args.no_relabel,
                              strip_suffixes=not args.keep_suffixes)

    freed = sum(entry["bytes"] for entry in deletions)
    relabels = sum(1 for entry in renames if entry.get("relabel"))
    print(f"folder        {root}")
    print(f"files         {total}")
    print(f"unique        {len(by_hash)}")
    print(f"redundant     {len(deletions)}  ({freed / 1024 ** 3:.2f} GB)")
    print(f"renames       {len(renames)}  (of which {relabels} fix a wrong extension)")

    if args.verbose or not args.apply:
        for entry in deletions[:50]:
            print(f"  dup  {entry['delete']}  ->  keep {entry['keep']}")
        if len(deletions) > 50:
            print(f"  ... and {len(deletions) - 50} more")
        for entry in renames:
            tag = "ext " if entry.get("relabel") else "name"
            print(f"  {tag} {entry['old']}  ->  {entry['new']}")

    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump({"root": root, "deletions": deletions, "renames": renames},
                      handle, indent=2)
        print(f"plan written  {args.json}")

    if not args.apply:
        print("\ndry run -- pass --apply to make these changes")
        return 0

    if not deletions and not renames:
        print("\nnothing to do")
        return 0

    # M-87: a default --apply that unlinks permanently is how a dry-run tool
    # eats a library. The trash is the default; --permanent is the ask.
    trash_dir = (os.path.abspath(args.trash) if args.trash else
                 (None if args.permanent else
                  os.path.join(os.path.abspath(root), ".dedupe-trash")))
    removed, freed_bytes, renamed, errors = apply_plan(
        root, deletions, renames, trash_dir)
    verb = "moved to trash" if trash_dir else "removed"
    print(f"\n{verb:<13} {removed} files ({freed_bytes / 1024 ** 3:.2f} GB)")
    print(f"renamed       {renamed}")
    if trash_dir:
        print(f"trash         {trash_dir}")
    for error in errors:
        print(f"  error: {error}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
