"""Lane 3 — advanced: yt-dlp/ffmpeg/aria2 subprocess launcher.

v1: probe PATH; if yt-dlp present, subprocess launches yt-dlp. Otherwise
degrade to lane 2 (server-safe) — feature flag degrades, never hard-fails.
"""

from __future__ import annotations

import subprocess
from typing import Any, Optional

from ..binaries import probe_binaries
from .lane2_direct import _acked_from_bytes, _proxies_for

LANE3_TIMEOUT_SEC = 3600


class Lane3Advanced:
    name = "advanced"

    def __init__(self, disk: Any, jobs: Any, telemetry: Any):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def available(self) -> bool:
        return bool(probe_binaries().get("yt-dlp"))

    def fetch_item(self, item: dict, on_progress=None) -> dict:
        """Subprocess yt-dlp into the item's .part; else degrade status."""
        yt_dlp = probe_binaries().get("yt-dlp")
        if not yt_dlp:
            return {"degraded": True, "reason": "yt-dlp not found on PATH"}

        item_id = item["itemId"]
        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(item["finalName"], subdir)
        part_path.parent.mkdir(parents=True, exist_ok=True)

        cmd = [yt_dlp, "--no-playlist", "--force-overwrite"]
        if item.get("referer"):
            cmd += ["--referer", item["referer"]]
        proxies = _proxies_for(item)
        if proxies:
            cmd += ["--proxy", proxies["https"]]
        cmd += ["-o", str(part_path), item["url"]]

        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=LANE3_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            return {"error": "hub-offline", "code": "yt-dlp-timeout"}
        except OSError as e:
            return {"error": "hub-offline", "code": type(e).__name__}

        if proc.returncode != 0:
            return {"error": "hub-offline", "code": f"yt-dlp-exit-{proc.returncode}"}

        # yt-dlp owns the resume, so the hub only needs the landed byte count.
        # Recording it as a contiguous ack table keeps a later lane-2 pass in
        # step with what actually landed on disk.
        size = part_path.stat().st_size if part_path.exists() else 0
        self.jobs.db.update_item(item_id, ackedChunks=_acked_from_bytes(size), bytesDone=size)
        if on_progress:
            on_progress(item_id, size)
        return {"bytesDone": size, "degraded": False, "yt_dlp": yt_dlp}
