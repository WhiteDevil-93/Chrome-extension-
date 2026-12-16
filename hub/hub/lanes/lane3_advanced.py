"""Lane 3 — advanced: yt-dlp/ffmpeg/aria2 subprocess launcher.

v1: probe PATH; if yt-dlp present, subprocess launches yt-dlp. Otherwise
degrade to lane 2 (server-safe) — feature flag degrades, never hard-fails.
"""

from __future__ import annotations

import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ..binaries import probe_binaries
from .lane2_direct import _acked_from_bytes, _named_error, _proxies_for, _route_name

LANE3_TIMEOUT_SEC = 3600
# yt-dlp reports progress on a stream the hub is not reading, so the part file
# is sampled instead. Two seconds is finer than any UI tick and cheap to ignore.
LANE3_POLL_SEC = 2


def _write_cookie_file(jar: dict, url: str, directory: Path) -> Path:
    """Write the jar as a Netscape cookie file so yt-dlp can read it with
    ``--cookies`` — the session cookies then live in a 0600 temp file instead of
    the command line, which is readable by any process listing the process table.
    The jar is the item's own cookies, captured for this URL, so the domain is
    the URL's host."""
    host = urlsplit(url).netloc.split(":")[0]
    path = directory / "cookies.txt"
    pairs = [(name, value) for name, value in list(jar.items())[:40] if name]
    lines = ["# Netscape HTTP Cookie File"]
    for name, value in pairs:
        lines.append(f".{host}\tTRUE\t/\tFALSE\t0\t{name}\t{value}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return path


def _landed_bytes(part_path: Path) -> int:
    """Bytes on disk for this item: main part plus not-yet-merged fragments."""
    total = 0
    try:
        total += part_path.stat().st_size
    except OSError:
        pass
    for extra in part_path.parent.glob(part_path.name + ".*"):
        try:
            total += extra.stat().st_size
        except OSError:
            continue
    return total


class Lane3Advanced:
    name = "advanced"

    def __init__(self, disk: Any, jobs: Any, telemetry: Any):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def available(self) -> bool:
        return bool(probe_binaries().get("yt-dlp"))

    def _run(self, cmd, part_path: Path, item_id: str, on_progress):
        """Run yt-dlp, sampling the part file while it works.

        Returns ``(returncode, output, timed_out)``. Output is captured to a
        temporary file rather than a pipe: over an hour yt-dlp can out-talk a
        pipe buffer, and the hub only polls.
        """
        peak = 0
        with tempfile.TemporaryFile("w+", encoding="utf-8", errors="replace") as log:
            proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT, text=True)
            deadline = time.monotonic() + LANE3_TIMEOUT_SEC
            while proc.poll() is None:
                if time.monotonic() >= deadline:
                    proc.kill()
                    proc.wait()
                    return None, "", True
                landed = _landed_bytes(part_path)
                # Fragments are deleted when they are merged, so the count is
                # reported as a peak and never goes backwards.
                if landed > peak:
                    peak = landed
                    if on_progress:
                        on_progress(item_id, peak)
                time.sleep(LANE3_POLL_SEC)
            proc.wait()
            log.seek(0)
            return proc.returncode, log.read(), False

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
        # RT-STAMP: only what this hub actually handed the engine. yt-dlp picks
        # its own User-Agent and this lane never checked it, so nothing is
        # claimed for it — a stamp that guesses is worse than a thin stamp.
        if item.get("referer"):
            self.jobs.db.stamp_request(item_id, {"Referer": item["referer"]})
        proxies = _proxies_for(item)
        # RT-OFFERED: same stamp as lane 2, same reason — the offer exists before
        # the subprocess does, and yt-dlp was handed --proxy for one hop only.
        self.jobs.db.update_item(
            item_id, offeredProxy=_route_name(proxies, False))
        # Same exit-block rule as lane 2: a 403/429 from Cloudflare names the exit,
        # not the URL. One direct retry, recorded on the item.
        attempts = [(proxies, False)] + ([(None, True)] if proxies else [])
        code = None
        # The jar rides in a temp file with 0600 perms, not on the command line:
        # a command line is readable by any process listing the process table.
        cookie_dir = tempfile.TemporaryDirectory(prefix="abl-cookies-")
        try:
            jar = item.get("cookies") or {}
            if isinstance(jar, dict) and jar:
                cookie_file = _write_cookie_file(jar, item["url"], Path(cookie_dir.name))
                base_cmd += ["--cookies", str(cookie_file)]
            for attempt_proxies, direct in attempts:
                cmd = list(base_cmd)
                if attempt_proxies:
                    cmd += ["--proxy", attempt_proxies["https"]]
                cmd += ["-o", str(part_path), item["url"]]
                try:
                    code, output, timed_out = self._run(cmd, part_path, item_id, on_progress)
                except OSError as e:
                    # RT-LANE3NAMED: `type(e).__name__` alone made a missing
                    # binary, a sharing violation and a forked-too-many-processes
                    # all read identically as `OSError`/`FileNotFoundError`, and
                    # it is the one failure this lane can only see here — the
                    # subprocess never started, so there is no yt-dlp stderr to
                    # quote. Lane 2 keeps the exception's words (RT-STREAMPROXY);
                    # this closes the same gap so all three lanes speak once.
                    return {"error": "hub-offline", "code": _named_error(e)}
                # RT-ROUTE: same stamp as lane 2, placed once the subprocess has
                # actually run, so a yt-dlp failure still names the hop it
                # failed through. yt-dlp was handed --proxy for this hop only.
                self.jobs.db.update_item(
                    item_id, route=_route_name(attempt_proxies, direct))
                if timed_out:
                    return {"error": "hub-offline", "code": "yt-dlp-timeout"}
                if code == 0:
                    if direct:
                        self.jobs.db.update_item(item_id, proxyBypassed=1)
                    break
                if direct or not any(str(s) in output for s in (403, 429, 503)):
                    break
        finally:
            cookie_dir.cleanup()

        if code != 0:
            return {"error": "hub-offline", "code": f"yt-dlp-exit-{code}"}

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
