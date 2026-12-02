"""Byte-level container sniffing, ported from lib/media-naming.js.

Kept small and standalone so the harness can assert the same verdicts as the
extension without loading the browser bundle.
"""

from __future__ import annotations


def _u32(data: bytes, offset: int) -> int:
    return int.from_bytes(data[offset:offset + 4], "big")


def sniff_container(data: bytes | None) -> str | None:
    if not data or len(data) < 4:
        return None
    b = bytes(data)
    if b[0] == 0x47 and len(b) >= 189 and b[188] == 0x47:
        return "mpegts"
    if b.startswith(bytes.fromhex("1a45dfa3")):
        return "matroska"
    if len(b) >= 8 and b[4:8] in (b"ftyp", b"styp", b"moov", b"moof"):
        offset, boxes = 0, []
        while offset + 8 <= len(b) and len(boxes) < 64:
            size = _u32(b, offset)
            kind = b[offset + 4:offset + 8]
            header = 16 if size == 1 and offset + 16 <= len(b) else 8
            if size == 1 and offset + 16 <= len(b):
                size = int.from_bytes(b[offset + 8:offset + 16], "big")
            if size < header or offset + size > len(b):
                break
            boxes.append(kind)
            offset += size
        if b"moov" in boxes:
            return "mp4"
        if b"moof" in boxes or b"styp" in boxes:
            return "mp4-fragment"
        if b"ftyp" in boxes:
            return "mp4"
    return None


def container_is_playable(container: str | None) -> bool:
    # Synthetic fixtures have no signature: that is expected, not a corrupt file.
    return container in (None, "mpegts", "matroska", "mp4")
