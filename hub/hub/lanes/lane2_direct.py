"""Lane 2 — direct HTTP fetch with Range-resume.

v1: hub fetches directly with requests. On Range reject (200 full body),
rewrites to .part2 and atomic-swaps. No chunk protocol — the extension
pushes the whole file in one request.
"""
import os
import re
import time
from urllib.parse import urljoin

import requests

from ..disk import CHUNK_SIZE


def extract_video_url(page_html, page_url):
    """Extract video stream URL from page HTML."""
    # Look for m3u8 playlists
    m3u8_matches = re.findall(r'src=["\']([^"\']+\.m3u8[^"\']*)["\']', page_html, re.IGNORECASE)
    if m3u8_matches:
        return urljoin(page_url, m3u8_matches[0])

    # Look for mp4/webm sources
    video_matches = re.findall(r'src=["\']([^"\']+\.(?:mp4|webm|m4v|mkv)[^"\']*)["\']', page_html, re.IGNORECASE)
    if video_matches:
        return urljoin(page_url, video_matches[0])

    # Look for data-src attributes
    data_src_matches = re.findall(r'data-src=["\']([^"\']+\.(?:mp4|webm|m3u8)[^"\']*)["\']', page_html, re.IGNORECASE)
    if data_src_matches:
        return urljoin(page_url, data_src_matches[0])

    return None


class Lane2Direct:
    def __init__(self, disk, jobs, telemetry):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def fetch_item(self, item, on_progress=None):
        """Direct fetch with Range-resume. Returns a result dict."""
        item_id = item["itemId"]
        final_name = item["finalName"]
        url = item["url"]
        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(final_name, subdir)
        part_path.parent.mkdir(parents=True, exist_ok=True)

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

        # Resume from last acknowledged chunk
        item_fresh = self.jobs.get_item(item_id) or item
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
            # Origin rejected Range — full re-fetch to .part2, atomic swap
            part2 = part_path.with_suffix(part_path.suffix + "2")
            with open(part2, "wb") as f:
                for chunk in resp.iter_content(CHUNK_SIZE):
                    if chunk:
                        f.write(chunk)
                        if on_progress:
                            on_progress(item_id, f.tell())
            resp.close()
            self.disk.atomic_swap_part2(final_name, part2, subdir)
        else:
            with open(part_path, "ab" if resume_offset > 0 else "wb") as f:
                for chunk in resp.iter_content(CHUNK_SIZE):
                    if chunk:
                        f.write(chunk)
                        if on_progress:
                            on_progress(item_id, f.tell())
            resp.close()

        total_now = part_path.stat().st_size
        # Record the full acked set from what actually landed
        full_chunks = (total_now + CHUNK_SIZE - 1) // CHUNK_SIZE if total_now else 0
        acked_full = []
        for i in range(full_chunks):
            start = i * CHUNK_SIZE
            end = min(start + CHUNK_SIZE, total_now)
            acked_full.append({"index": i, "byteLength": end - start})
        self.jobs.db.update_item(item_id, ackedChunks=acked_full, bytesDone=total_now)
        return {"bytesDone": total_now, "rangeRejected": range_rejected}


def _contiguous_bytes(acked):
    """Compute contiguous bytes from acknowledged chunks."""
    if not acked:
        return 0
    acked_sorted = sorted(acked, key=lambda c: c["index"])
    total = 0
    expected_index = 0
    for chunk in acked_sorted:
        if chunk["index"] != expected_index:
            break
        total += chunk["byteLength"]
        expected_index += 1
    return total
