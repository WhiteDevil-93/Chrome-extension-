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

    def resolve_final_name(self, namingHint: Optional[str], url: str, itemId: str) -> str:
        """Hub-resolved final name with collision semantics (H4):
        <name>.ext, <name>(2).ext, <name>(3).ext, ... first free counter.
        Never returns an empty name."""
        ext = guess_extension(url)
        base = sanitize_filename(namingHint or "", fallback=sanitize_filename(itemId, "untitled"))
        if not base:
            base = "untitled"
        existing = {p.name for p in self.root.iterdir() if p.is_file()}
        candidate = base + ext
        n = 1
        while candidate in existing:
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
        chunk. Idempotent for the same (index, data) — overwrite."""
        path = self.part_path(finalName)
        with open(path, "ab") as f:
            f.seek(index * CHUNK_SIZE)
            f.write(data)
        return path.stat().st_size

    def part_bytes(self, finalName: str) -> int:
        p = self.part_path(finalName)
        return p.stat().st_size if p.exists() else 0

    def rename_part(self, finalName: str) -> Path:
        """On complete: .part → final. Returns the final path."""
        part = self.part_path(finalName)
        final = self.final_path(finalName)
        if part.exists():
            if final.exists():
                final = self._next_free(final.stem + self._ext_of(final))
            part.rename(final)
        return final

    def _ext_of(self, final: Path) -> str:
        return final.suffix

    def _next_free(self, base: str) -> Path:
        i = 2
        while (self.root / f"{base} ({i}){self._ext_of(self.root / base)}").exists():
            i += 1
        return self.root / f"{base} ({i}){self._ext_of(self.root / base)}"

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
