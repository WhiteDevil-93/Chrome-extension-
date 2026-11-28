"""Binaries — PATH probing for lane-3 subprocess tools.

Design doc: hub-design.md §H2 (lane 3) + §7b.
"""

from __future__ import annotations

import shutil
from typing import Any, Optional

PROBE_TOOLS = ["yt-dlp", "yt-dlp.exe", "ffmpeg", "ffmpeg.exe", "aria2c", "aria2c.exe", "curl", "curl.exe"]


def probe_binaries() -> dict[str, Optional[str]]:
    """Return {tool: path-or-None} for each probed tool."""
    out: dict[str, Optional[str]] = {}
    for tool in PROBE_TOOLS:
        base = tool.replace(".exe", "")
        out[base] = out.get(base) or shutil.which(tool) or shutil.which(base)
    # normalize names
    return {
        "yt-dlp": out.get("yt-dlp"),
        "ffmpeg": out.get("ffmpeg"),
        "aria2c": out.get("aria2c"),
        "curl": out.get("curl"),
    }
