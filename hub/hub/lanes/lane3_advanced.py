"""Lane 3 — advanced: yt-dlp/ffmpeg/aria2 subprocess launcher.

v1: probe PATH; if yt-dlp present, subprocess launches yt-dlp. Otherwise
degrade to lane 2 (server-safe) — feature flag degrades, never hard-fails.
"""

from __future__ import annotations

import subprocess
from typing import Any, Optional

from ..binaries import probe_binaries


class Lane3Advanced:
    name = "advanced"

    def __init__(self, disk: Any, jobs: Any, telemetry: Any):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def available(self) -> bool:
        return bool(probe_binaries().get("yt-dlp"))

    def fetch_item(self, item: dict, on_progress=None) -> dict:
        """v1: subprocess yt-dlp if available; else degrade (return status)."""
        binaries = probe_binaries()
        yt_dlp = binaries.get("yt-dlp")
        if not yt_dlp:
            return {"degraded": True, "reason": "yt-dlp not found on PATH"}
        # v1 stub — real subprocess launch ships with the lane-3 phase
        return {"degraded": False, "yt_dlp": yt_dlp}
