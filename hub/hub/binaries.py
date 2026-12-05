"""Binaries — PATH probing for lane-3 subprocess tools.

Design doc: hub-design.md §H2 (lane 3) + §7b.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Optional

PROBE_TOOLS = ["yt-dlp", "yt-dlp.exe", "ffmpeg", "ffmpeg.exe", "aria2c", "aria2c.exe", "curl", "curl.exe"]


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


def probe_binaries() -> dict[str, Optional[str]]:
    """Return {tool: path-or-None} for each probed tool."""
    out: dict[str, Optional[str]] = {}
    for tool in PROBE_TOOLS:
        base = tool.replace(".exe", "")
        out[base] = out.get(base) or _resolve(tool) or _resolve(base)
    # normalize names
    return {
        "yt-dlp": out.get("yt-dlp"),
        "ffmpeg": out.get("ffmpeg"),
        "aria2c": out.get("aria2c"),
        "curl": out.get("curl"),
    }
