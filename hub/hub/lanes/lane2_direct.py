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



import re

def extract_video_url(page_html, page_url):
    """Extract video stream URL from page HTML."""
    # Look for m3u8 playlists
    m3u8_pattern = r'src=["']([^"']+.m3u8[^"']*)["']'
    matches = re.findall(m3u8_pattern, page_html, re.IGNORECASE)
    if matches:
        from urllib.parse import urljoin
        return urljoin(page_url, matches[0])
    
    # Look for mp4/webm sources
    video_pattern = r'src=["']([^"']+\.(mp4|webm|m4v|mkv)[^"']*)["']'
    matches = re.findall(video_pattern, page_html, re.IGNORECASE)
    if matches:
        from urllib.parse import urljoin
        return urljoin(page_url, matches[0][0])
    
    # Look for data-src attributes
    data_src_pattern = r'data-src=["']([^"']+\.(mp4|webm|m3u8)[^"']*)["']'
    matches = re.findall(data_src_pattern, page_html, re.IGNORECASE)
    if matches:
        from urllib.parse import urljoin
        return urljoin(page_url, matches[0][0])
    
    return None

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
        
        # If URL looks like a video page, scrape it for the actual stream URL
        if not url.endswith(('.mp4', '.webm', '.m3u8', '.mkv', '.mov')):
            try:
                resp = requests.get(url, timeout=30, headers={'User-Agent': 'Mozilla/5.0'})
                if resp.status_code == 200:
                    stream_url = extract_video_url(resp.text, url)
                    if stream_url:
                        print(f"Worker: scraped stream URL from {url[:50]}...")
                        url = stream_url
            except Exception as e:
                print(f"Worker: page scrape failed for {url[:50]}...: {e}")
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
