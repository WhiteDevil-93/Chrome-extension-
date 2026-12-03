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

        base_cmd = [yt_dlp, "--no-playlist", "--force-overwrite"]
        if item.get("referer"):
            base_cmd += ["--referer", item["referer"]]
        proxies = _proxies_for(item)
        # Same exit-block rule as lane 2: a 403/429 from Cloudflare names the exit,
        # not the URL. One direct retry, recorded on the item.
        attempts = [(proxies, False)] + ([(None, True)] if proxies else [])
        proc = None
        for attempt_proxies, direct in attempts:
            cmd = list(base_cmd)
            if attempt_proxies:
                cmd += ["--proxy", attempt_proxies["https"]]
            cmd += ["-o", str(part_path), item["url"]]
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=LANE3_TIMEOUT_SEC)
            except subprocess.TimeoutExpired:
                return {"error": "hub-offline", "code": "yt-dlp-timeout"}
            except OSError as e:
                return {"error": "hub-offline", "code": type(e).__name__}
            if proc.returncode == 0:
                if direct:
                    self.jobs.db.update_item(item_id, proxyBypassed=1)
                break
            output = f"{proc.stderr or ''}{proc.stdout or ''}"
            if direct or not any(str(s) in output for s in (403, 429, 503)):
                break

        if proc.returncode != 0:
            return {"error": "hub-offline", "code": f"yt-dlp-exit-{proc.returncode}"}

        # yt-dlp appends the container suffix to a template without one, and a
        # merged HLS/DASH download lands as `<part>.<ext>` while its fragments
        # were `<part>.fNNN.<ext>`. The completion step renames the bare `.part`,
        # so normalise here: keep the largest landing artifact as the `.part`
        # and drop the leftovers.
        if not part_path.exists():
            landed = [p for p in part_path.parent.glob(part_path.name + ".*") if p.is_file()]
            if not landed:
                return {"error": "hub-internal", "code": "yt-dlp-wrote-nothing"}
            landed.sort(key=lambda p: p.stat().st_size, reverse=True)
            landed[0].rename(part_path)
            for leftover in landed[1:]:
                try:
                    leftover.unlink()
                except OSError:
                    pass

        # yt-dlp owns the resume, so the hub only needs the landed byte count.
        # Recording it as a contiguous ack table keeps a later lane-2 pass in
        # step with what actually landed on disk.
        size = part_path.stat().st_size if part_path.exists() else 0
        self.jobs.db.update_item(item_id, ackedChunks=_acked_from_bytes(size), bytesDone=size)
        if on_progress:
            on_progress(item_id, size)
        return {"bytesDone": size, "degraded": False, "yt_dlp": yt_dlp}
