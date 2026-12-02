"""Container-safe muxing for CLEAR, operator-owned or synthetic segments.

No decryption happens here. The guard is deliberate: a fragmented MP4 segment
without its init segment cannot be reconstructed by any tool, and handing one
to ffmpeg produces "trun track id unknown, no tfhd was found". Detect that
shape and refuse rather than producing a corrupt file that looks finished.
"""

from __future__ import annotations

from pathlib import Path

from .media_naming import sniff_container, container_is_playable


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
    for index, chunk in enumerate(segments):
        container = sniff_container(chunk)
        if container == "mp4-fragment" and require_playable:
            raise MuxError(
                f"segment {index} is fragmented MP4 without an init segment "
                "(no tfhd/moov); no remux can make it playable. Refusing to "
                "write a corrupt file."
            )
        if not container_is_playable(container) and require_playable:
            raise MuxError(f"segment {index} is not a playable container: {container}")
    target = Path(out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"".join(segments))
    return target
