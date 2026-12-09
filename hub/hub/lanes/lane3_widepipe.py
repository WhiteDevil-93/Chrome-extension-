"""Lane 3-prime — widepipe: hand a DRM candidate to the widepipe engine.

The hub does not decrypt anything itself. It selects the engine for the
manifest host from `config["widepipe"]["engines"]`, passes the item's own
session headers, runs `python -m widepipe acquire ... --execute`, and maps the
JSON receipt into the item row. A missing engine is a named skip, never a
silent lane-2 fallback: DRM candidates do not have a plain HTTP answer.

The receipt is the only success signal: ok, executed, output, keyCount. The
output is written beside the .part, then moved onto it so the existing
`complete_item` rename/checksum/placement path stays the single completion.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

from .lane2_direct import BROWSER_UA, _cookie_header

DEFAULT_TIMEOUT_SEC = 3600
DEFAULT_ROOT = Path(__file__).resolve().parents[2] / "widepipe"


def _redact(value: str) -> str:
    return re.sub(r"\?[^\s\"']+", "?[REDACTED-QUERY]", str(value or ""))


def _last_json(stdout: str) -> dict | None:
    for line in reversed((stdout or "").strip().splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            return value
    return None


class Lane3Widepipe:
    name = "widepipe"

    def __init__(self, config: dict | None, disk, jobs, telemetry):
        self.config = config or {}
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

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
        return engines.get(host.lower()) or engines.get("*")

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
        return headers

    def fetch_item(self, item: dict, on_progress=None) -> dict:
        item_id = item["itemId"]
        url = item["url"]
        host = (urlsplit(url).hostname or "").lower()
        engine = self.engine_for(host)
        if not engine:
            return {"error": "engine-missing",
                    "code": f"no widepipe engine configured for {host}"}

        metadata = item.get("metadata") or {}
        input_path = metadata.get("encryptedInput") or metadata.get("inputPath")
        if not input_path:
            return {"error": "engine-missing",
                    "code": "widepipe item has no metadata.encryptedInput; hub has no segment downloader"}

        wp = self._widepipe_config()
        root = Path(engine.get("root") or wp.get("root") or DEFAULT_ROOT)
        python = engine.get("python") or wp.get("python") or sys.executable
        timeout = int(engine.get("timeoutSec") or wp.get("timeoutSec") or DEFAULT_TIMEOUT_SEC)

        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(item["finalName"], subdir)
        part_path.parent.mkdir(parents=True, exist_ok=True)
        # ffmpeg infers the container from the suffix; ".part" has none. Write
        # a real .mp4 beside it, then move it onto .part for complete_item.
        tmp_out = part_path.with_name(part_path.name + ".mp4")

        cmd = [
            str(python), "-m", "widepipe", "acquire", url,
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
        for name, value in self._headers(item):
            cmd += ["--header", f"{name}: {value}"]

        env = dict(os.environ)
        env["WIDEPIPE_ENABLE_LIVE_PATH"] = "1"
        env["WIDEPIPE_EXECUTE"] = "1"
        env["WIDEPIPE_ALLOW_DEV_TARGETS"] = "1"
        tools = {**((wp.get("tools") or {})), **(engine.get("tools") or {})}
        if tools.get("mp4decrypt"):
            env["WIDEPIPE_MP4DECRYPT"] = str(tools["mp4decrypt"])
        if tools.get("ffmpeg"):
            env["WIDEPIPE_FFMPEG"] = str(tools["ffmpeg"])

        print(f"lane3-widepipe: {item_id} engine={engine.get('provider') or 'clearkey'} "
              f"host={host} url={_redact(url)}")
        try:
            proc = subprocess.run(
                cmd, cwd=str(root), env=env, capture_output=True, text=True,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            tmp_out.unlink(missing_ok=True)
            return {"error": "engine-failed", "code": "widepipe-timeout"}

        receipt = _last_json(proc.stdout)
        if receipt is None:
            tail = (proc.stderr or proc.stdout or "")[-300:]
            tmp_out.unlink(missing_ok=True)
            return {"error": "engine-failed",
                    "code": f"widepipe-unparseable (exit {proc.returncode}): {tail}"}

        executed = bool(receipt.get("executed"))
        key_count = int(receipt.get("keyCount") or 0)
        print(f"lane3-widepipe: {item_id} receipt ok={bool(receipt.get('ok'))} "
              f"executed={executed} keyCount={key_count} "
              f"output={_redact(receipt.get('output'))} "
              f"reason={_redact(receipt.get('reason'))}")
        self.jobs.db.update_item(
            item_id, engine=self.name, executed=1 if executed else 0, keyCount=key_count)

        if proc.returncode != 0 or not receipt.get("ok") or not executed:
            reason = str(receipt.get("reason") or (proc.stderr or "")[-300:] or "unknown")
            tmp_out.unlink(missing_ok=True)
            return {"error": "engine-failed", "code": f"widepipe: {reason}"[:400]}

        if not tmp_out.is_file():
            return {"error": "engine-failed", "code": "widepipe reported ok but wrote no output"}

        os.replace(tmp_out, part_path)
        size = part_path.stat().st_size
        self.jobs.db.update_item(item_id, bytesDone=size, bytesTotal=size)
        if on_progress:
            on_progress(item_id, size)
        return {"bytesDone": size, "executed": True, "keyCount": key_count,
                "output": str(part_path)}
