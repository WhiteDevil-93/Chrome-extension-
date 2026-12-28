"""Shared media vocabulary for the Python lanes.

The extension's Node-facing module and this module read the same packaged
``media-kinds.json``.  The browser's plain-script fallback is checked against
that file by the JavaScript media-kind tests; Python must not need Node just
to classify a URL.
"""
from __future__ import annotations

import json
from pathlib import Path
from urllib.parse import urlsplit

_DATA = json.loads(Path(__file__).with_name("media-kinds.json").read_text(encoding="utf-8"))
KIND_CONTAINERS = {
    kind: tuple(extensions) for kind, extensions in _DATA.items()
}
VIDEO_EXTENSIONS = KIND_CONTAINERS["video"]
AUDIO_EXTENSIONS = KIND_CONTAINERS["audio"]
IMAGE_EXTENSIONS = KIND_CONTAINERS["image"]
GIF_EXTENSIONS = KIND_CONTAINERS["gif"]
MANIFEST_EXTENSIONS = tuple(
    extension for extension in VIDEO_EXTENSIONS
    if extension in {"m3u8", "mpd", "ism", "mss", "m4s"}
)
STREAM_EXTENSIONS = VIDEO_EXTENSIONS + AUDIO_EXTENSIONS
MEDIA_PATH_SUFFIXES = tuple(f".{extension}" for extension in STREAM_EXTENSIONS)
AUDIO_PATH_SUFFIXES = tuple(f".{extension}" for extension in AUDIO_EXTENSIONS)


def path_has_suffix(url: str, suffixes: tuple[str, ...]) -> bool:
    """Test the URL path, never its signed query or fragment."""
    return (urlsplit(url or "").path or "").lower().endswith(suffixes)


def is_audio_url(url: str) -> bool:
    return path_has_suffix(url, AUDIO_PATH_SUFFIXES)
