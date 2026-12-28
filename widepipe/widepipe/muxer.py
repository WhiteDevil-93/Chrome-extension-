"""Container-safe muxing for CLEAR, operator-owned or synthetic segments.

No decryption happens here. The guard is deliberate: a fragmented MP4 segment
without its init segment cannot be reconstructed by any tool, and handing one
to ffmpeg produces "trun track id unknown, no tfhd was found". Detect that
shape and refuse rather than producing a corrupt file that looks finished.
"""

from __future__ import annotations

import json
from pathlib import Path

from .media_naming import container_is_playable, sniff_container

# M-17: ceiling for the joined output. Segments come off the wire; the write is
# bounded and the overflow is named instead of filling the disk.
MUX_MAX_OUTPUT_BYTES = 8 * 1024 * 1024 * 1024


class MuxError(RuntimeError):
    pass


def mux(segments: list[bytes], out_path: str | Path,
        require_playable: bool = True) -> Path:
    """Concatenate clear segments into one file.

    Synthetic fixtures are plain bytes; real operators would call ffmpeg here
    with an explicit format. The function refuses fragmented-MP4-without-init
    input because that is the exact failure mode seen in the field logs.
    """
    if not segments:
        raise MuxError("no segments to mux")
    saw_mp4_init = False
    for index, chunk in enumerate(segments):
        container = sniff_container(chunk)
        if require_playable and _is_json_payload(chunk):
            raise MuxError(f"segment {index} is JSON, not a media container")
        if container == "mp4" and b"moov" in chunk:
            # A moov-bearing init may be followed by any number of moof
            # fragments.  A bare ftyp is not enough to establish that contract.
            saw_mp4_init = True
        if container == "mp4-fragment" and require_playable and not saw_mp4_init:
            raise MuxError(
                f"segment {index} is fragmented MP4 without an init segment "
                "(no tfhd/moov); no remux can make it playable. Refusing to "
                "write a corrupt file."
            )
        # An allowed fragment is playable only as part of the init+fragment
        # sequence above; container_is_playable intentionally remains strict
        # for callers that classify one isolated chunk.
        if (container != "mp4-fragment" and not container_is_playable(container)
                and require_playable):
            raise MuxError(f"segment {index} is not a playable container: {container}")
    target = Path(out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    # M-17: a ceiling on the joined size. The segments came off the wire; an
    # unbounded join is an unbounded write with no counter to notice it.
    total = sum(len(segment) for segment in segments)
    if total > MUX_MAX_OUTPUT_BYTES:
        raise MuxError(f"muxed output {total} bytes exceeds {MUX_MAX_OUTPUT_BYTES}")
    target.write_bytes(b"".join(segments))
    return target


def _is_json_payload(chunk: bytes) -> bool:
    """Distinguish an error document from the plain-byte synthetic fixtures."""
    stripped = bytes(chunk).lstrip()
    if not stripped.startswith((b"{", b"[")):
        return False
    try:
        value = json.loads(stripped.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return False
    return isinstance(value, (dict, list))
