"""Lane 3 — advanced: yt-dlp/ffmpeg/aria2 subprocess launcher.

v1: probe PATH; if yt-dlp present, subprocess launches yt-dlp. Otherwise
degrade to lane 2 (server-safe) — feature flag degrades, never hard-fails.
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ..binaries import invalidate_binary_cache, probe_binaries
from ..media_kinds import AUDIO_PATH_SUFFIXES
from ..protocol import ErrorClass, http_error_class, names_proxy_failure
from .lane2_direct import _acked_from_bytes, _named_error, _proxies_for, _route_name

LANE3_TIMEOUT_SEC = 3600
# yt-dlp reports progress on a stream the hub is not reading, so the part file
# is sampled instead. Two seconds is finer than any UI tick and cheap to ignore.
LANE3_POLL_SEC = 2
# RT-TIMEOUTWORDS: how much of the engine's log survives into the errorCode.
# Other lanes cap a code at 400 characters (lane3_widepipe.py uses [:400]);
# 380 leaves room for the "yt-dlp-timeout: " prefix so the whole code stays
# inside the same budget the widepipe lane already holds itself to.
_TIMEOUT_TAIL_CHARS = 380
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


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


def _is_audio_item(item: dict) -> bool:
    """Whether the item explicitly names an audio deliverable.

    A page URL is not enough to infer this; explicit kind/MIME metadata wins,
    and only a direct audio suffix is the fallback. Unknown pages retain the
    traditional video format policy rather than guessing away their video.
    """
    metadata = item.get("metadata") or {}
    for source in (item, metadata):
        kind = str(source.get("kind") or source.get("mediaKind") or "").lower()
        if kind:
            return kind in ("audio", "music")
        mime = str(source.get("mimeType") or source.get("contentType") or "").lower()
        if mime:
            return mime.startswith("audio/")
    return (urlsplit(item.get("url") or "").path or "").lower().endswith(AUDIO_PATH_SUFFIXES)


def _is_numbered_fragment(path: Path, part_path: Path) -> bool:
    """yt-dlp's disposable fNNN fragment, not an alternate final output."""
    return re.match(r"^" + re.escape(part_path.name) + r"\.f\d+\.", path.name) is not None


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


_HTTP_ERROR_WORD = re.compile(r"HTTP Error (\d{3})")


def _http_status(output: str):
    """RT-HTTPWORD: the HTTP status inside yt-dlp's own words, or None.

    Measured 2026-12-16 with this machine's own yt-dlp (`C:\\Python314\\Scripts\\
    yt-dlp.EXE`) against a local origin, so no network and no guesswork: a 404
    exits 1 saying `[generic] video: Unable to download webpage: HTTP Error 404:
    Not Found (caused by <HTTPError 404: Not Found>)`, and a 403 exits 1 saying
    `HTTP Error 403: Forbidden`. The token is yt-dlp's wording, not ours.
    The other two lanes already carry it — the live corpus holds **104 rows**
    whose errorCode starts `http-` and every one is `server-safe` — while the
    advanced lane had never produced one in 20 deaths, all of them filed
    `yt-dlp-exit-1`.
    """
    match = _HTTP_ERROR_WORD.search(output or "")
    return int(match.group(1)) if match else None


def _engine_death(output: str, exit_code, proxied: bool) -> str:
    """RT-ADVCLASS: what to call a yt-dlp run that started and did not succeed.

    This lane used to answer `hub-offline` ("the hub could not reach the
    origin") for every subprocess death, which is a claim about the hub that
    the lane is in no position to make — the hub was up, because it spawned
    the child, and the child ran long enough to return. Measured 2026-12-16 on
    the live table: a retried row died in **10728 ms** as
    `failed / hub-offline / yt-dlp-exit-1`, and the retry that killed it was
    answered by the same hub in the same second. 18 of 18 retried `hub-offline`
    rows came back with the class preserved, so the label was never a
    measurement of liveness; it was the lane's default.

    The engine's own words decide, with the machinery the other two lanes
    already use (`protocol.names_proxy_failure`): output that names a dead hop
    is the road, and on a proxied attempt a mid-stream reset or stall is the
    road too. Everything else is the engine failing to produce this file —
    which is a fact about this lane on this host, and is therefore allowed to
    count toward demotion, where `hub-offline` is exonerated by
    `lane_memory.classify_lane_error` (app.py:1566-1567, RT-LANEBLAME).
    `widepipe_segments.py:122` already refuses to call an answered thing
    `hub-offline`; this closes the same lie in the third lane.

    RT-HTTPWORD widens it one step further: when the engine's words carry an
    HTTP status, the status names the failure, through `protocol.http_error_class`
    — the same map the other lanes use, so yt-dlp dying on a 403 is `auth-wall`,
    a 404 is `not-found`, a 429 is `rate-limited`, and a 410 is `expired-url`,
    which the worker already treats as a dead link rather than a lane defect
    (`app.py:57,1548` and `lane2_direct.py:42`). A 5xx deliberately stays
    `hub-offline`, because that is what the map says a 5xx is: the origin or its
    CDN unable to serve right now, which is the road and is retryable.
    """
    if names_proxy_failure(output or "", proxied=proxied):
        return ErrorClass.PROXY_DOWN.value
    status = _http_status(output)
    if status is not None:
        return http_error_class(status)
    return ErrorClass.ENGINE_FAILED.value


def _log_tail(log, limit: int = _TIMEOUT_TAIL_CHARS) -> str:
    """RT-TIMEOUTWORDS: the engine's last words, bounded for the errorCode column.

    Called only from the kill path, where the child is dead and the temporary
    log is still open. Reading the whole file and tailing it is deliberate:
    text-mode seeking by byte count across an encoding is fiddly, an hour of
    yt-dlp chatter is a few megabytes at worst, and the read happens once per
    death, not once per poll.
    """
    try:
        log.seek(0)
        text = log.read()
    except (OSError, ValueError):
        return ""
    text = " ".join(text.split())
    return text[-limit:] if len(text) > limit else text


class Lane3Advanced:
    name = "advanced"

    def __init__(self, disk: Any, jobs: Any, telemetry: Any, network_only: bool = False):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry
        self.network_only = network_only

    def available(self) -> bool:
        return bool(probe_binaries().get("yt-dlp"))

    def _run(self, cmd, part_path: Path, item_id: str, on_progress):
        """Run yt-dlp, sampling the part file while it works.

        Returns ``(returncode, output, timed_out)``. Output is captured to a
        temporary file rather than a pipe: over an hour yt-dlp can out-talk a
        pipe buffer, and the hub only polls. On the kill path the return code
        is ``None`` and the output is the bounded tail of that log, not an
        empty string (RT-TIMEOUTWORDS).
        """
        peak = 0
        with tempfile.TemporaryFile("w+", encoding="utf-8", errors="replace") as log:
            proc = subprocess.Popen(
                cmd, stdout=log, stderr=subprocess.STDOUT, text=True,
                creationflags=_NO_WINDOW)
            deadline = time.monotonic() + LANE3_TIMEOUT_SEC
            while proc.poll() is None:
                if time.monotonic() >= deadline:
                    proc.kill()
                    proc.wait()
                    # RT-TIMEOUTWORDS: this was the one death in the lane that
                    # reported nothing. Every other arm had an exit code or an
                    # exception name; a kill after LANE3_TIMEOUT_SEC reported
                    # the literal empty string, so the row read
                    # `yt-dlp-timeout` with no trace of what the child was
                    # saying when it died — and the log was open at that exact
                    # moment and thrown away.
                    return None, _log_tail(log), True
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
        # The operator wants full-quality media, not a hover preview or trailer.
        # Match the native host's yt-dlp policy: best available video+audio,
        # reject preview-shaped titles, and mux the result to MP4.
        reject_title = "preview|trailer|teaser|sample|promo|thumb|poster"
        # A Windows .cmd shim lets cmd.exe interpret the regex's pipes unless
        # the value is quoted. Real yt-dlp .exe launches need no quoting.
        if os.name == "nt" and str(yt_dlp).lower().endswith((".cmd", ".bat")):
            reject_title = f'"{reject_title}"'
        audio_only = _is_audio_item(item)
        base_cmd = [
            yt_dlp, "--no-playlist", "--force-overwrite",
            "--format", "bestaudio/best" if audio_only else "bestvideo+bestaudio/best",
        ]
        if not audio_only:
            base_cmd += ["--reject-title", reject_title,
                         "--merge-output-format", "mp4"]
        if self.network_only:
            base_cmd += ["--hls-prefer-native"]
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
                    # A binary can be repaired between attempts; do not let a
                    # cached probe hide the recovery from the next item.
                    invalidate_binary_cache()
                    probe_binaries()
                    # RT-LANE3NAMED: `type(e).__name__` alone made a missing
                    # binary, a sharing violation and a forked-too-many-processes
                    # all read identically as `OSError`/`FileNotFoundError`, and
                    # it is the one failure this lane can only see here — the
                    # subprocess never started, so there is no yt-dlp stderr to
                    # quote. Lane 2 keeps the exception's words (RT-STREAMPROXY);
                    # this closes the same gap so all three lanes speak once.
                    # RT-ADVCLASS: `engine-failed`, not `hub-offline` — there is
                    # no network event in this arm at all. The binary was found on
                    # PATH by `probe_binaries()` forty lines up and the spawn then
                    # failed (sharing violation, fork limit, privileges), which is
                    # the engine failing locally. The exception's name in `code`
                    # is what distinguishes those; the class says which door.
                    return {"error": ErrorClass.ENGINE_FAILED.value,
                            "code": _named_error(e)}
                # RT-ROUTE: same stamp as lane 2, placed once the subprocess has
                # actually run, so a yt-dlp failure still names the hop it
                # failed through. yt-dlp was handed --proxy for this hop only.
                self.jobs.db.update_item(
                    item_id, route=_route_name(attempt_proxies, direct))
                if timed_out:
                    # RT-ADVCLASS deliberately does not call this an engine
                    # failure. Every other arm in this function is an answer (an
                    # exit code, an exception name); a timeout is the absence of
                    # one, killed by our own LANE3_TIMEOUT_SEC after an hour. An
                    # hour of no answer with the hub demonstrably alive is the
                    # road, and the road has two names: RT-NAMETIMEOUT's rule is
                    # that a stall on a proxied pull is the hop's, a stall on the
                    # home line is the origin's or the hub's. RT-TIMEOUTWORDS
                    # adds the third witness — if the child's own last words name
                    # a dead hop, the home line gets named too, and those words
                    # now ride the errorCode instead of dying in a temp file.
                    hop = bool(attempt_proxies) or names_proxy_failure(output)
                    return {"error": (ErrorClass.PROXY_DOWN.value if hop
                                      else ErrorClass.HUB_OFFLINE.value),
                            "code": (f"yt-dlp-timeout: {output}" if output
                                     else "yt-dlp-timeout")}
                if code == 0:
                    if direct:
                        self.jobs.db.update_item(item_id, proxyBypassed=1)
                    break
                if direct or not any(str(s) in output for s in (403, 429, 503)):
                    break
        finally:
            cookie_dir.cleanup()

        if code != 0:
            # RT-ADVCLASS: `code`/`output`/`attempt_proxies` are the last
            # attempt's, which is the one that produced this exit code.
            # RT-HTTPWORD: when the engine named a status, the status leads the
            # code — that is the shape the dead-link tally already pattern-matches
            # (`DEAD_LINK_CAUSE_WHERE` looks for `%http-410%`, db.py:515) and the
            # shape 104 live server-safe rows already use. The exit code stays in
            # parentheses, so nothing an operator had is lost.
            exit_code = f"yt-dlp-exit-{code}"
            status = _http_status(output)
            detail = (" ".join(output.split())[-300:] if code == 2 else "")
            detail = re.sub(r"\?[^\s\"']+", "?[REDACTED-QUERY]", detail)
            return {"error": _engine_death(output, code, bool(attempt_proxies)),
                    "code": (f"http-{status} ({exit_code})" if status
                             else (f"{exit_code}: {detail}" if detail else exit_code))}

        # yt-dlp appends the container suffix to a template without one, and a
        # merged HLS/DASH download lands as `<part>.<ext>` while its fragments
        # were `<part>.fNNN.<ext>`. The completion step renames the bare `.part`,
        # so normalise here. Largest wins for an ordinary video; a known audio
        # item prefers an audio artifact. Only numbered fragments are disposable:
        # deleting every smaller sibling used to discard a desired alternate
        # audio/subtitle/final output along with the temporary fragments.
        if not part_path.exists():
            landed = [p for p in part_path.parent.glob(part_path.name + ".*") if p.is_file()]
            if not landed:
                return {"error": "hub-internal", "code": "yt-dlp-wrote-nothing"}
            candidates = landed
            if audio_only:
                audio_landed = [p for p in landed if p.suffix.lower() in AUDIO_PATH_SUFFIXES]
                if audio_landed:
                    candidates = audio_landed
            candidates.sort(key=lambda p: p.stat().st_size, reverse=True)
            candidates[0].rename(part_path)
            for leftover in candidates[1:]:
                if not _is_numbered_fragment(leftover, part_path):
                    continue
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
