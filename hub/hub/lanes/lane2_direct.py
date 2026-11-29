"""Lane 2 — server-safe: direct fetch, re-harvest loop.

v1: hub fetches directly with requests. On Range reject (200 full body),
re-fetches to .part2 and atomically swaps .part2 → .part, resuming from the
acked offset — never a blind append.
"""

from __future__ import annotations

from typing import Any, Optional

import requests
import os

from ..disk import DiskManager, CHUNK_SIZE


def _contiguous_bytes(acked: list[dict]) -> int:
    by_index = {a["index"]: a for a in acked}
    expected = 0
    total = 0
    while expected in by_index:
        total += by_index[expected]["byteLength"]
        expected += 1
    return total


class Lane2Direct:
    name = "server-safe"

    def __init__(self, disk: DiskManager, jobs: Any, telemetry: Any):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def fetch_item(self, item: dict, on_progress=None) -> dict:
        """Direct fetch with Range-resume. Returns a result dict."""
        itemId = item["itemId"]
        finalName = item["finalName"]
        url = item["url"]
        part_path = self.disk.part_path(finalName)
        part_path.parent.mkdir(parents=True, exist_ok=True)

        item_fresh = self.jobs.get_item(itemId) or item
        acked = item_fresh.get("ackedChunks") or []
        resume_offset = _contiguous_bytes(acked)

        headers = {"Range": f"bytes={resume_offset}-"} if resume_offset > 0 else {}
        socks_proxy = os.environ.get("ABL_HUB_SOCKS_PROXY")
        proxies = {"http": f"socks5://{socks_proxy}", "https": f"socks5://{socks_proxy}"} if socks_proxy else None
        try:
            resp = requests.get(url, headers=headers, stream=True, timeout=60, proxies=proxies)
        except Exception as e:
            return {"error": "hub-offline", "code": type(e).__name__}

        range_rejected = resp.status_code == 200 and resume_offset > 0

        if range_rejected:
            # origin rejected Range — full re-fetch to .part2, atomic swap
            part2 = part_path.with_suffix(part_path.suffix + "2")
            with open(part2, "wb") as f:
                for chunk in resp.iter_content(CHUNK_SIZE):
                    if chunk:
                        f.write(chunk)
                        if on_progress:
                            on_progress(itemId, f.tell())
            resp.close()
            self.disk.atomic_swap_part2(finalName, part2)
        else:
            with open(part_path, "ab" if resume_offset > 0 else "wb") as f:
                for chunk in resp.iter_content(CHUNK_SIZE):
                    if chunk:
                        f.write(chunk)
                        if on_progress:
                            on_progress(itemId, f.tell())
            resp.close()

        total_now = part_path.stat().st_size
        # record the full acked set from what actually landed
        full_chunks = (total_now + CHUNK_SIZE - 1) // CHUNK_SIZE if total_now else 0
        acked_full = []
        for i in range(full_chunks):
            start = i * CHUNK_SIZE
            end = min(start + CHUNK_SIZE, total_now)
            acked_full.append({"index": i, "byteLength": end - start})
        self.jobs.db.update_item(itemId, ackedChunks=acked_full, bytesDone=total_now)
        return {"bytesDone": total_now, "rangeRejected": range_rejected}
