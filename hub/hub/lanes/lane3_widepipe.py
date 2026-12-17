"""Lane 3-prime — widepipe: hand a DRM candidate to the widepipe engine.

The hub does not decrypt anything itself. It selects the engine for the
manifest host from `config["widepipe"]["engines"]`, passes the item's own
session headers, runs `python -m widepipe acquire ... --execute`, and maps the
JSON receipt into the item row. A missing engine is a named skip, never a
silent lane-2 fallback: DRM candidates do not have a plain HTTP answer.

Two segment sources, in order:
  1. the extension's pre-saved file (`metadata.encryptedInput`) — fast path;
  2. the hub's own SegmentDownloader (manifest -> init + segments).
`segmentsFetched`/`segmentsSource` make the choice visible on every row.

The receipt is the only success signal: ok, executed, output, keyCount. The
output is written beside the .part, then moved onto it so the existing
`complete_item` rename/checksum/placement path stays the single completion.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from ..hostnames import host_of, normalize_host
from .lane2_direct import BROWSER_UA, _cookie_header, _proxies_for, _route_name
from .widepipe_segments import (
    SegmentDownloader,
    SegmentError,
    looks_like_manifest,
)

DEFAULT_TIMEOUT_SEC = 3600
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
DEFAULT_ROOT = Path(__file__).resolve().parents[2] / "widepipe"
# W3: HTTP answers that mean "this link is dead", not "no engine".
_DEAD_LINK_STATUSES = frozenset({401, 403, 404, 410})
# The probe is deterministic and direct: environment proxies must not make it a
# second failure mode (urllib does not speak SOCKS from the environment), and a
# probe that cannot reach the net fails safe back to engine-missing.
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _redact(value: str) -> str:
    return re.sub(r"\?[^\s\"']+", "?[REDACTED-QUERY]", str(value or ""))


def _norm_kid(value) -> str:
    """A KID as bare lowercase hex. Manifests write dashed, sometimes
    upper-case UUIDs; the engines hand back bare hex (audit 3.1) — compare on
    the hex, never on the spelling."""
    return re.sub(r"[^0-9a-f]", "", str(value or "").lower())


def _audio_key(receipt: dict, audio_kid: str) -> tuple[str | None, str]:
    """The key that decrypts the audio track, and why there might be none.

    A multi-KID service encrypts audio and video under different KIDs, so
    muxing with ``keys[0]`` regardless of the audio's KID writes a file whose
    audio never decrypts (audit 3.4). The selection, in order:
      - the manifest named the audio's KID and an acquired key carries it:
        that key;
      - the receipt carries no KIDs at all (a ``content_keys``-only receipt):
        nothing to match on, first key — the single-key case;
      - the manifest named the audio's KID and no acquired key carries it: a
        definite mismatch, named — never a guess;
      - no keys at all: named.
    """
    entries = [entry for entry in receipt.get("keys") or []
               if isinstance(entry, dict) and entry.get("key")]
    by_kid = {_norm_kid(entry.get("kid")): entry["key"]
              for entry in entries if entry.get("kid")}
    flat = [entry["key"] for entry in entries] or [
        key for key in (receipt.get("content_keys") or []) if key]
    if not flat:
        return None, "widepipe returned no key for audio"
    kid = _norm_kid(audio_kid)
    if not kid:
        return flat[0], ""
    if not by_kid:
        return flat[0], ""
    if kid in by_kid:
        return by_kid[kid], ""
    return None, (f"audio-key-mismatch: the manifest's audio KID {kid} "
                  f"is not among the {len(flat)} acquired key(s)")


def _last_json(stdout: str) -> dict | None:
    lines = (stdout or "").strip().splitlines()
    for start in range(len(lines) - 1, -1, -1):
        line = lines[start].strip()
        if not line.startswith("{"):
            continue
        # Single line first (the CLI's contract), then the whole trailing block
        # so an indented dump from any producer still names its failure.
        for candidate in (line, "\n".join(lines[start:])):
            try:
                value = json.loads(candidate)
            except ValueError:
                continue
            if isinstance(value, dict):
                return value
    return None


def widepipe_env(env: dict, item: dict) -> dict:
    """Hand the widepipe child the exit the hub is already using. Mutates and returns.

    RT-WIDEPIPE-SOCKS. The hub's own segment downloader is proxied —
    `widepipe_segments.py` imports `_proxies_for` and passes `proxies=` to
    `requests.get` (widepipe_segments.py:387-393), contrary to the older comment in
    this file's RT-ROUTE stamp — but the engine runs as a **child process** with its
    own sockets, and the hub spawned it with `WIDEPIPE_ENABLE_LIVE_PATH`,
    `WIDEPIPE_EXECUTE` and `WIDEPIPE_ALLOW_DEV_TARGETS` only. widepipe reads
    `WIDEPIPE_SOCKS_PROXY` (widepipe/widepipe/_socks.py:34, `PROXY_VAR`) and accepts
    the same `socks5h://host:port` shape the hub stores in `items.route`; without it
    widepipe goes `direct` for a clearnet host, and for an `.onion` destination the
    named refusal is `resolve_route` rule 3 — "an `.onion` destination with no usable
    route is a named refusal" — so the DRM lane cannot serve a dark-web manifest at
    all. `setdefault`, because an operator who exports the variable themselves meant it.
    """
    if not env.get("WIDEPIPE_SOCKS_PROXY"):
        proxies = _proxies_for(item) or {}
        raw = (proxies.get("https") or "").strip()
        if raw:
            env["WIDEPIPE_SOCKS_PROXY"] = raw
    return env


def _is_mp4(path: Path) -> bool:
    """CMAF/fMP4 box signature: a box header's type sits at bytes 4..8.

    RT-CENCSNIFF: only consulted so a **keyless** fMP4 ladder is remuxed instead
    of refused. The old gate called every non-TS "a CENC engine is needed" when no
    key line was present at all, and ffmpeg remuxes plain fMP4 happily.
    """
    try:
        data = Path(path).read_bytes()[:12]
    except OSError:
        return False
    return len(data) >= 8 and data[4:8] in (b"ftyp", b"styp", b"moof", b"sidx")


def _is_mpegts(path: Path) -> bool:
    """TS sync check: 0x47 at 0 and at the first 188-byte boundary."""
    try:
        data = Path(path).read_bytes()[:400]
    except OSError:
        return False
    if len(data) <= 188:
        return False
    return data[0] == 0x47 and data[188] == 0x47


class Lane3Widepipe:
    name = "widepipe"

    def __init__(self, config: dict | None, disk, jobs, telemetry):
        self.config = config or {}
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry
        self.segments = SegmentDownloader(jobs, disk, self.config)
        # RT-SEGTIMEOUT: the read budget is what killed three live segment pulls
        # ("read timeout=60.0" after 78.0 / 63.1 / 1.8 MB), and until now it lived
        # only in source. Announced at boot — the only moment the config is read
        # for it — so `hub bootlog` and the log file carry the number, and the
        # two shapes are printed apart because the proxied hop (every hidden_pull
        # item) is deliberately wider than a direct one.
        direct = self.segments._timeout(None)
        proxied = self.segments._timeout({"https": "socks5h://127.0.0.1:9055"})
        print(f"lane3-widepipe: segment read budget {direct:.0f}s direct / "
              f"{proxied:.0f}s proxied (widepipe.segmentTimeoutSec pins it)")

    def available(self) -> bool:
        return True

    def _widepipe_config(self) -> dict:
        return self.config.get("widepipe", {}) or {}

    def engine_for(self, host: str) -> dict | None:
        if not host:
            return None
        wp = self._widepipe_config()
        if not wp.get("enabled", False):
            return None
        engines = wp.get("engines", {}) or {}
        host = normalize_host(host)
        for name, engine in engines.items():
            if name != "*" and normalize_host(name) == host:
                return engine
        return engines.get("*")

    def _headers(self, item: dict) -> list[tuple[str, str]]:
        headers: list[tuple[str, str]] = [("User-Agent", BROWSER_UA)]
        referer = item.get("referer")
        if referer:
            headers.append(("Referer", referer))
        cookie = _cookie_header(item)
        if cookie:
            headers.append(("Cookie", cookie))
        metadata = item.get("metadata") or {}
        csrf = metadata.get("csrf") or metadata.get("x-csrf-token")
        if csrf:
            headers.append(("x-csrf-token", str(csrf)))
        # M-116: item-supplied headers ride last and win, case-insensitively —
        # the CLI takes --header pairs verbatim, duplicates would confuse it.
        for name, value in (item.get("headers") or {}).items():
            name = str(name)
            headers = [(n, v) for (n, v) in headers if n.lower() != name.lower()]
            headers.append((name, str(value)))
        return headers

    def _ffmpeg(self, engine: dict) -> str:
        tools = {**((self._widepipe_config().get("tools") or {})),
                 **((engine.get("tools") or {}))}
        return str(tools.get("ffmpeg") or shutil.which("ffmpeg") or "ffmpeg")

    def _mux_audio(self, video: Path, audio: str, key: str, engine: dict,
                   item_id: str) -> tuple[bool, str]:
        ffmpeg = self._ffmpeg(engine)
        audio_dec = video.with_name(f"{item_id}-audio-dec.mp4")
        muxed = video.with_name(f"{item_id}-muxed.mp4")
        try:
            first = subprocess.run(
                [ffmpeg, "-y", "-v", "error", "-decryption_key", key,
                 "-i", audio, "-c", "copy", str(audio_dec)],
                capture_output=True, text=True, timeout=600, creationflags=_NO_WINDOW)
            if first.returncode != 0:
                return False, (first.stderr or "audio decrypt failed")[-300:]
            second = subprocess.run(
                [ffmpeg, "-y", "-v", "error", "-i", str(video), "-i", str(audio_dec),
                 "-c", "copy", "-movflags", "+faststart", str(muxed)],
                capture_output=True, text=True, timeout=600, creationflags=_NO_WINDOW)
            if second.returncode != 0:
                return False, (second.stderr or "audio mux failed")[-300:]
            muxed.replace(video)
            return True, ""
        finally:
            audio_dec.unlink(missing_ok=True)
            muxed.unlink(missing_ok=True)

    def _remux_plaintext(self, item_id, input_path, audio_path, tmp_out,
                         part_path, segment_dir, started, on_progress) -> dict:
        """Concat-remux the on-disk track to the final container. Nothing
        crosses a port; the receipt names bytes, speed and, on failure, why."""
        wp = self._widepipe_config()
        timeout = int(wp.get("timeoutSec") or DEFAULT_TIMEOUT_SEC)
        ffmpeg = self._ffmpeg({})
        mux = [ffmpeg, "-y", "-v", "error", "-i", str(input_path)]
        if audio_path:
            mux += ["-i", str(audio_path)]
        mux += ["-c", "copy", str(tmp_out)]
        try:
            proc = subprocess.run(mux, capture_output=True, text=True,
                                  timeout=timeout, creationflags=_NO_WINDOW)
        except subprocess.TimeoutExpired:
            proc = None
        if proc is None or proc.returncode != 0 or not tmp_out.is_file():
            tmp_out.unlink(missing_ok=True)
            shutil.rmtree(segment_dir, ignore_errors=True)
            # This used to read `(proc.stderr if proc else "timeout") or "unknown"`,
            # which collapsed three different facts into one useless string: ffmpeg
            # timed out, ffmpeg exited nonzero with quiet stderr, or ffmpeg exited 0
            # and produced no file. Observed live 2026-12-14 as
            # "engine-failed: plaintext remux: unknown", which named nothing.
            if proc is None:
                reason = "timeout"
            else:
                stderr = (proc.stderr or "").strip()
                if stderr:
                    reason = stderr
                elif proc.returncode:
                    reason = "ffmpeg exit %d, no output file" % proc.returncode
                else:
                    reason = "ffmpeg exit 0, produced no output file"
            return {"error": "engine-failed",
                    "code": f"plaintext remux: {str(reason)[-200:]}"}
        os.replace(tmp_out, part_path)
        shutil.rmtree(segment_dir, ignore_errors=True)
        size = part_path.stat().st_size
        self.jobs.db.update_item(item_id, engine=self.name, executed=1,
                                 keyCount=0, bytesDone=size, bytesTotal=size)
        if on_progress:
            on_progress(item_id, size)
        elapsed = max(time.time() - started, 1e-6)
        return {"bytesDone": size, "executed": True, "keyCount": 0,
                "speedBps": round(size / elapsed), "output": str(part_path)}

    def _fetch_plaintext_manifest(self, item: dict, on_progress=None) -> dict:
        """Phase 3's disk-direct manifest path with no CENC engine: staged
        segment parts in a temp dir, an on-disk remux, a receipt that can be
        read back. An encrypted manifest names the missing engine."""
        item_id = item["itemId"]
        wp = self._widepipe_config()
        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(item["finalName"], subdir)
        part_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_out = part_path.with_name(part_path.name + ".mp4")
        started = time.time()
        download_item = dict(item)
        download_item["maxHeight"] = wp.get("maxHeight")
        download_item["preferSd"] = bool(wp.get("preferSd"))
        try:
            fetched = self.segments.fetch(download_item, on_progress=on_progress)
        except SegmentError as error:
            return {"error": error.error, "code": error.code}
        input_path = Path(fetched["video"])
        segment_dir = fetched.get("tempDir")
        if not (_is_mpegts(input_path) or _is_mp4(input_path)):
            shutil.rmtree(segment_dir, ignore_errors=True)
            return {"error": "engine-missing",
                    "code": "container: merged segments are neither MPEG-TS nor "
                            "fragmented MP4, and no key line named an engine"}
        self.jobs.db.update_item(
            item_id, segmentsFetched=int(fetched.get("segments") or 0),
            segmentsSource="hub")
        return self._remux_plaintext(item_id, input_path, fetched.get("audio"),
                                     tmp_out, part_path, segment_dir, started,
                                     on_progress)

    def _probe_link_dead(self, item: dict) -> str | None:
        """W3: an engine miss on an already-dead signed URL (observed: xhcdn
        403 "Key is expired", 15 live rows) must not be labelled
        engine-missing — the engine was never the problem. Best-effort ranged
        GET with the browser UA and the item's own cookie jar; 401/403/404/410
        means the link died before any engine could touch it. Any other status
        and any probe error keep the engine-missing label: fail in the safe
        direction, and never let the probe add a second failure mode.

        Returns the code suffix (query-redacted) or None."""
        try:
            req = urllib.request.Request(item["url"], headers={
                "User-Agent": BROWSER_UA,
                "Range": "bytes=0-0",
            })
            cookie = _cookie_header(item)
            if cookie:
                req.add_header("Cookie", cookie)
            with _NO_PROXY_OPENER.open(req, timeout=8) as resp:
                return None if resp.status not in _DEAD_LINK_STATUSES \
                    else f"HTTP {resp.status}"
        except urllib.error.HTTPError as error:
            if error.code not in _DEAD_LINK_STATUSES:
                return None
            suffix = ""
            try:
                snippet = _redact(
                    " ".join(error.read(200).decode("utf-8", "replace").split())
                )[:80]
                if snippet:
                    suffix = f" ({snippet})"
            except Exception:
                pass
            return f"HTTP {error.code}{suffix}"
        except Exception:
            return None

    def fetch_item(self, item: dict, on_progress=None) -> dict:
        item_id = item["itemId"]
        url = item["url"]
        started = time.time()
        host = host_of(url)
        # RT-ROUTE: stamped before anything touches the wire, so even an
        # engine-missing row says how it would have been fetched. 'engine' is
        # not a hop the hub chose — the segment fetcher and the engine both open
        # their own sockets. (The older claim here, that widepipe_segments.py had
        # zero proxy references, is wrong and RT-WIDEPIPE-SOCKS says so: the
        # segment downloader passes proxies= to requests.get, and widepipe_env
        # hands the engine WIDEPIPE_SOCKS_PROXY from the same _proxies_for.)
        # RT-OFFERED: so the offer this lane names is the offer its child gets.
        self.jobs.db.update_item(item_id, route="engine",
                                 offeredProxy=_route_name(_proxies_for(item), False))
        engine = self.engine_for(host)
        if not engine:
            presaved = bool((item.get("metadata") or {}).get("encryptedInput")
                            or (item.get("metadata") or {}).get("inputPath"))
            if (looks_like_manifest(url) or item.get("manifestByContent")) and not presaved:
                # Phase 3: a manifest is stream units, not a file — the segment
                # lane owns it with or without a CENC engine. Plaintext TS
                # remuxes with ffmpeg; an encrypted manifest (or a pre-saved
                # input that needs the engine's keys) names the missing engine
                # instead of pretending to a file answer.
                return self._fetch_plaintext_manifest(item, on_progress)
            dead = self._probe_link_dead(item)
            if dead:
                return {"error": "signing-expired",
                        "code": f"link dead before engine: {dead}"}
            return {"error": "engine-missing",
                    "code": f"no widepipe engine configured for {host} - "
                            f"untag lane='widepipe' to route via lane2, or set "
                            f"widepipe.engines.{host} in config.json"}

        wp = self._widepipe_config()
        root = Path(engine.get("root") or wp.get("root") or DEFAULT_ROOT)
        python = engine.get("python") or wp.get("python") or sys.executable
        timeout = int(engine.get("timeoutSec") or wp.get("timeoutSec") or DEFAULT_TIMEOUT_SEC)

        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(item["finalName"], subdir)
        part_path.parent.mkdir(parents=True, exist_ok=True)
        # ffmpeg infers the container from the suffix; ".part" has none.
        tmp_out = part_path.with_name(part_path.name + ".mp4")

        metadata = item.get("metadata") or {}
        input_path = metadata.get("encryptedInput") or metadata.get("inputPath")
        manifest_url = url
        audio_path = None
        audio_kid = ""
        segment_dir = None
        if input_path:
            self.jobs.db.update_item(item_id, segmentsFetched=0, segmentsSource="extension")
        else:
            download_item = dict(item)
            download_item["maxHeight"] = engine.get("maxHeight") or wp.get("maxHeight")
            download_item["preferSd"] = bool(engine.get("preferSd") or wp.get("preferSd"))
            try:
                fetched = self.segments.fetch(download_item, on_progress=on_progress)
            except SegmentError as error:
                if error.error == "signing-expired":
                    return {"error": "signing-expired", "code": error.code}
                if error.error == "cf-block":
                    return {"error": "auth-wall", "code": error.code}
                return {"error": "engine-failed", "code": error.code}
            input_path = fetched["video"]
            manifest_url = fetched.get("manifestUrl") or url
            audio_path = fetched.get("audio")
            audio_kid = fetched.get("audioKid") or ""
            segment_dir = fetched.get("tempDir")
            self.jobs.db.update_item(
                item_id, segmentsFetched=int(fetched.get("segments") or 0),
                segmentsSource="hub")

            if segment_dir is not None and _is_mpegts(Path(input_path)):
                # Plaintext HLS: the segments already landed as staged parts
                # and concatenated on disk in the temp dir, so this is a
                # remux, not a licence round — no widepipe subprocess, no
                # port-carried blob. The receipt still names bytes and speed.
                return self._remux_plaintext(item_id, Path(input_path),
                                             audio_path, tmp_out, part_path,
                                             segment_dir, started, on_progress)

        cmd = [
            str(python), "-m", "widepipe", "acquire", manifest_url,
            "--no-dry-run", "--execute",
            "--provider", str(engine.get("provider") or "clearkey"),
            "--licence-client", str(engine.get("licence_client") or "clearkey"),
            "--gate=", "--emit-keys",
            "--output", str(tmp_out), "--input", str(input_path),
        ]
        if engine.get("executor"):
            cmd += ["--executor", str(engine["executor"])]
        if engine.get("targets"):
            cmd += ["--targets", str(engine["targets"])]
        # RT-STAMPLANE: the request column says "the request the lane actually
        # sent" (db.py:1000), and on an engine row that is a statement about this
        # child, not about whoever handed the item over. Measured 2026-12-16 on
        # the live table: 64 of the 129 widepipe rows carry a request, and those
        # 64 are exactly the 64 rows stamped route='engine' -- the number is not
        # a coincidence, it is lane 2's stamp surviving an escalation, because
        # widepipe never stamped and update_item never cleared. So the column
        # read `{"Range": "bytes=0-", ...}` on rows whose child was handed
        # UA/Referer/Cookie and no open Range at all, and an engine run was
        # unreplayable from its own row. Stamp the list this child is actually
        # given, before it is launched, beside the route stamp's promise. The
        # segment sub-path needs no stamp of its own: it fetches with
        # _browser_headers(item) (widepipe_segments.py:31,459), the same builder
        # lane 2 stamped with, so a segment row's inherited stamp was already
        # true apart from the per-segment Range. Cookie is dropped by
        # stamp_request itself -- the jar has a sealed column and a plaintext
        # copy here would sit where the seal does not reach.
        child_headers = self._headers(item)
        self.jobs.db.stamp_request(item_id, dict(child_headers))
        for name, value in child_headers:
            cmd += ["--header", f"{name}: {value}"]

        env = dict(os.environ)
        env["WIDEPIPE_ENABLE_LIVE_PATH"] = "1"
        env["WIDEPIPE_EXECUTE"] = "1"
        env["WIDEPIPE_ALLOW_DEV_TARGETS"] = "1"
        # RT-WIDEPIPE-SOCKS: the child gets the hub's exit too, so an engine run can
        # prove the hop it is stamped with instead of borrowing the segment lane's.
        widepipe_env(env, item)
        tools = {**((wp.get("tools") or {})), **(engine.get("tools") or {})}
        if tools.get("mp4decrypt"):
            env["WIDEPIPE_MP4DECRYPT"] = str(tools["mp4decrypt"])
        if tools.get("ffmpeg"):
            env["WIDEPIPE_FFMPEG"] = str(tools["ffmpeg"])

        print(f"lane3-widepipe: {item_id} engine={engine.get('provider') or 'clearkey'} "
              f"host={host} url={_redact(url)} input={_redact(str(input_path))}")
        try:
            proc = subprocess.run(
                cmd, cwd=str(root), env=env, capture_output=True, text=True,
                timeout=timeout, creationflags=_NO_WINDOW,
            )
        except subprocess.TimeoutExpired:
            tmp_out.unlink(missing_ok=True)
            if segment_dir:
                shutil.rmtree(segment_dir, ignore_errors=True)
            return {"error": "engine-failed", "code": "widepipe-timeout"}

        receipt = _last_json(proc.stdout)
        if receipt is None:
            tail = (proc.stderr or proc.stdout or "")[-300:]
            tmp_out.unlink(missing_ok=True)
            if segment_dir:
                shutil.rmtree(segment_dir, ignore_errors=True)
            return {"error": "engine-failed",
                    "code": f"widepipe-unparseable (exit {proc.returncode}): {tail}"}

        seam = str(receipt.get("seam") or "")
        if seam:
            tmp_out.unlink(missing_ok=True)
            if segment_dir:
                shutil.rmtree(segment_dir, ignore_errors=True)
            detail = str(receipt.get("error") or receipt.get("reason") or "unknown")
            return {"error": "engine-failed",
                    "code": f"widepipe-seam {seam}: {detail}"[:400]}

        executed = bool(receipt.get("executed"))
        key_count = int(receipt.get("keyCount") or 0)
        self.jobs.db.update_item(
            item_id, engine=self.name, executed=1 if executed else 0, keyCount=key_count)
        print(f"lane3-widepipe: {item_id} receipt ok={bool(receipt.get('ok'))} "
              f"executed={executed} keyCount={key_count} "
              f"output={_redact(receipt.get('output'))} "
              f"reason={_redact(receipt.get('reason'))}")

        if proc.returncode != 0 or not receipt.get("ok") or not executed:
            reason = str(receipt.get("reason") or (proc.stderr or "")[-300:] or "unknown")
            tmp_out.unlink(missing_ok=True)
            if segment_dir:
                shutil.rmtree(segment_dir, ignore_errors=True)
            return {"error": "engine-failed", "code": f"widepipe: {reason}"[:400]}

        if not tmp_out.is_file():
            if segment_dir:
                shutil.rmtree(segment_dir, ignore_errors=True)
            return {"error": "engine-failed", "code": "widepipe reported ok but wrote no output"}

        if audio_path:
            key, why = _audio_key(receipt, audio_kid)
            if not key:
                tmp_out.unlink(missing_ok=True)
                if segment_dir:
                    shutil.rmtree(segment_dir, ignore_errors=True)
                return {"error": "engine-failed", "code": why[:400]}
            ok, reason = self._mux_audio(tmp_out, audio_path, key, engine, item_id)
            if not ok:
                tmp_out.unlink(missing_ok=True)
                if segment_dir:
                    shutil.rmtree(segment_dir, ignore_errors=True)
                return {"error": "engine-failed", "code": f"audio mux: {reason}"[:400]}

        os.replace(tmp_out, part_path)
        if segment_dir:
            shutil.rmtree(segment_dir, ignore_errors=True)
        size = part_path.stat().st_size
        self.jobs.db.update_item(item_id, bytesDone=size, bytesTotal=size)
        if on_progress:
            on_progress(item_id, size)
        elapsed = max(time.time() - started, 1e-6)
        return {"bytesDone": size, "executed": True, "keyCount": key_count,
                "speedBps": round(size / elapsed), "output": str(part_path)}
