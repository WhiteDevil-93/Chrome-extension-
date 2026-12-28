"""Shared URL media-kind parser backed by the packaged vocabulary.

The extension and hub keep their existing ``hub/hub/media-kinds.json``
compatibility copy; the build tests pin both JSON files to the same bytes.
Scraper uses this module through its existing widepipe dependency, so URL
classification does not depend on a second hand-typed extension table.
"""

from __future__ import annotations

import json
from pathlib import Path
from urllib.parse import urlsplit

_DATA = json.loads(Path(__file__).with_name("media-kinds.json").read_text(encoding="utf-8"))
KIND_CONTAINERS = {
    kind: frozenset(extensions) for kind, extensions in _DATA.items()
}
VIDEO_EXTENSIONS = KIND_CONTAINERS["video"]
AUDIO_EXTENSIONS = KIND_CONTAINERS["audio"]
IMAGE_EXTENSIONS = KIND_CONTAINERS["image"]
GIF_EXTENSIONS = KIND_CONTAINERS["gif"]
# m4s is a media segment, not a playlist. ISM/MSS are manifest containers.
MANIFEST_EXTENSIONS = frozenset({"m3u8", "mpd", "ism", "mss"})


def path_extension(url: str) -> str:
    """Return the final path segment's suffix, ignoring query and fragment."""
    try:
        path = urlsplit(url or "").path
    except (TypeError, ValueError):
        return ""
    tail = path.rsplit("/", 1)[-1]
    dot = tail.rfind(".")
    if dot < 0 or dot == len(tail) - 1:
        return ""
    return tail[dot + 1:].lower()


def kind_for_url(url: str) -> str | None:
    """Classify a URL once; callers map these kinds to their public vocabulary."""
    extension = path_extension(url)
    if not extension:
        return None
    if extension in MANIFEST_EXTENSIONS:
        return "playlist"
    if extension in GIF_EXTENSIONS:
        return "gif"
    if extension in IMAGE_EXTENSIONS:
        return "image"
    if extension in AUDIO_EXTENSIONS:
        return "audio"
    if extension in VIDEO_EXTENSIONS:
        return "video"
    return None


__all__ = [
    "AUDIO_EXTENSIONS",
    "GIF_EXTENSIONS",
    "IMAGE_EXTENSIONS",
    "KIND_CONTAINERS",
    "MANIFEST_EXTENSIONS",
    "VIDEO_EXTENSIONS",
    "kind_for_url",
    "path_extension",
]
