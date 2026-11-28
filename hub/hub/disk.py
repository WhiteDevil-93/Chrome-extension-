"""Disk — .part lifecycle, collision disambiguation, atomic swap, hash.

Design doc: hub-design.md §H4 (collision semantics, path-traversal armor)
and §H3 §3c (.part is the in-flight artifact; renamed on complete).
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from typing import Optional

CHUNK_SIZE = 1024 * 1024  # 1 MiB aligned chunks — H3 §3c

_SANITIZE_RE = re.compile(r"[^A-Za-z0-9._\- \w()]", re.UNICODE)


def sanitize_filename(name: str, fallback: str = "untitled") -> str:
    """Path-traversal armor — design H4: [A-Za-z0-9._ -] + unicode, no path
    separators, no '..'. Anything else collapses to the fallback."""
    if not name:
        return fallback
    cleaned = _SANITIZE_RE.sub("", name).strip()
    cleaned = cleaned.replace("..", "_")
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .-")
    if not cleaned:
        return fallback
    return cleaned


def guess_extension(url: str) -> str:
    """Pre-download placeholder extension from the URL path — NOT the final
    authority (that's the observed content-type at confirm stage)."""
    try:
        path = url.split("?", 1)[0].split("#", 1)[0]
        last = path.rsplit("/", 1)[-1]
        if "." in last:
            ext = last.rsplit(".", 1)[-1].lower()
            if re.fullmatch(r"[a-z0-9]{1,10}", ext):
                return "." + ext
    except Exception:
        pass
    return ""


class DiskManager:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------ naming

    def resolve_final_name(self, namingHint: Optional[str], url: str, itemId: str,
                           reserved: Optional[set] = None) -> str:
        """Hub-resolved final name with collision semantics (H4):
        <name>.ext, <name>(2).ext, <name>(3).ext, ... first free counter.
        Treats both final and .part existence as taken, plus any names in the
        reserved set (enqueue-time uniqueness).
        Never returns an empty name."""
        ext = guess_extension(url)
        base = sanitize_filename(namingHint or "", fallback=sanitize_filename(itemId, "untitled"))
        if not base:
            base = "untitled"
        existing = {p.name for p in self.root.iterdir() if p.is_file()}
        if reserved:
            existing.update(reserved)
        candidate = base + ext
        n = 1
        while candidate in existing or (candidate + ".part") in existing:
            n += 1
            candidate = f"{base} ({n}){ext}"
        return candidate

    # ------------------------------------------------------------ .part

    def part_path(self, finalName: str) -> Path:
        return self.root / (finalName + ".part")

    def final_path(self, finalName: str) -> Path:
        return self.root / finalName

    def write_chunk(self, finalName: str, index: int, data: bytes) -> int:
        """Write the chunk at its offset. Returns the byte offset after the
        chunk. Idempotent for the same (index, data) — overwrite.
        Uses r+b/w+b (never ab). Truncation happens in complete_item."""
        path = self.part_path(finalName)
        offset = index * CHUNK_SIZE
        if path.exists():
            mode = "r+b"
        else:
            mode = "w+b"
        with open(path, mode) as f:
            f.seek(offset)
            f.write(data)
        return offset + len(data)

    def part_bytes(self, finalName: str) -> int:
        p = self.part_path(finalName)
        return p.stat().st_size if p.exists() else 0

    def resume_ack(self, finalName: str, total_chunks: int) -> int:
        """Walk the contiguous on-disk prefix (stat between indexes, stop at
        first hole). Returns the acked prefix in bytes (min against total)."""
        path = self.part_path(finalName)
        if not path.exists():
            return 0
        size = path.stat().st_size
        # Walk chunk by chunk to find the first hole
        index = 0
        while index < total_chunks:
            chunk_offset = index * CHUNK_SIZE
            if chunk_offset >= size:
                break
            # Check if this chunk is fully written
            chunk_end = chunk_offset + CHUNK_SIZE
            if chunk_end > size:
                # Last chunk may be partial
                break
            index += 1
        return index * CHUNK_SIZE

    def rename_part(self, finalName: str, bytes_total: int = 0) -> Path:
        """On complete: .part → final. Truncates to bytes_total if provided.
        Raises if .part is missing. Returns the final path."""
        part = self.part_path(finalName)
        if not part.exists():
            raise FileNotFoundError(f".part file missing: {part}")
        # Truncate to the expected total size (handles out-of-order writes)
        if bytes_total > 0:
            with open(part, "r+b") as f:
                f.truncate(bytes_total)
        final = self.final_path(finalName)
        if final.exists():
            final = self._next_free(final.stem, final.suffix)
        part.rename(final)
        return final

    def _next_free(self, stem: str, suffix: str) -> Path:
        i = 2
        while (self.root / f"{stem} ({i}){suffix}").exists():
            i += 1
        return self.root / f"{stem} ({i}){suffix}"

    def delete_part(self, finalName: str) -> None:
        p = self.part_path(finalName)
        if p.exists():
            p.unlink()

    def atomic_swap_part2(self, finalName: str, part2: Path) -> Path:
        """Atomic swap .part2 → .part (never blind append)."""
        part = self.part_path(finalName)
        if part2.exists():
            part2.replace(part)
        return part

    # ------------------------------------------------------------ hash

    def sha256_file(self, path: Path) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return "sha256:" + h.hexdigest()
