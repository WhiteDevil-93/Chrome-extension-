"""Binaries — PATH probing for lane-3 subprocess tools.

Design doc: hub-design.md §H2 (lane 3) + §7b.
"""

from __future__ import annotations

import os
import shutil
import time
from pathlib import Path
from typing import Optional

PROBE_TOOLS = ["yt-dlp", "yt-dlp.exe", "ffmpeg", "ffmpeg.exe", "aria2c", "aria2c.exe", "curl", "curl.exe"]
PROBE_CACHE_TTL_SEC = 30.0
_PROBE_CACHE: tuple[tuple, float, dict[str, Optional[str]]] | None = None


def _resolve(tool: str) -> Optional[str]:
    """M-47: the env override wins over PATH, the same contract the native host
    keeps (ABLIERATED_*_PATH). A bare PATH lookup means whatever the first
    directory on PATH holds becomes the tool the hub spawns."""
    # Same spelling the native host's resolveTool uses: ABLIERATED_YTDLP_PATH.
    env_key = f"ABLIERATED_{tool.upper().replace('-', '').replace('.', '')}_PATH"
    candidate = os.environ.get(env_key)
    if candidate and Path(candidate).exists():
        return candidate
    return shutil.which(tool)


def _probe_key() -> tuple:
    overrides = tuple(sorted(
        (key, value) for key, value in os.environ.items()
        if key.startswith("ABLIERATED_") and key.endswith("_PATH")
    ))
    # Resolver identity keeps monkeypatched/test resolvers from sharing a
    # production result, while PATH and overrides invalidate real installs.
    return os.environ.get("PATH", ""), overrides, shutil.which, _resolve


def invalidate_binary_cache() -> None:
    """Explicit recovery after installing/repairing a tool or a spawn failure."""
    global _PROBE_CACHE
    _PROBE_CACHE = None


def probe_binaries(*, refresh: bool = False) -> dict[str, Optional[str]]:
    """Return a cached tool map, rescanning on refresh/TTL/environment change."""
    global _PROBE_CACHE
    key = _probe_key()
    now = time.monotonic()
    if (not refresh and _PROBE_CACHE is not None
            and _PROBE_CACHE[0] == key
            and now - _PROBE_CACHE[1] < PROBE_CACHE_TTL_SEC):
        return dict(_PROBE_CACHE[2])
    out: dict[str, Optional[str]] = {}
    for tool in PROBE_TOOLS:
        base = tool.replace(".exe", "")
        out[base] = out.get(base) or _resolve(tool) or _resolve(base)
    normalized = {
        "yt-dlp": out.get("yt-dlp"),
        "ffmpeg": out.get("ffmpeg"),
        "aria2c": out.get("aria2c"),
        "curl": out.get("curl"),
    }
    _PROBE_CACHE = (key, now, normalized)
    return dict(normalized)
