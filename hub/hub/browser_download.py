"""Download one media URL with isolated headless Chrome and CDP."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path

import websocket

from .browser_mint import _AD_WORDS, _MEDIA_SUFFIXES


class BrowserDownloadError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _debugger_url(port: int, deadline: float) -> str:
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1) as response:
                targets = json.loads(response.read().decode("utf-8"))
            return next(target["webSocketDebuggerUrl"]
                        for target in targets if target.get("type") == "page")
        except (OSError, ValueError, KeyError):
            time.sleep(0.2)
    raise BrowserDownloadError("chrome-debug-unavailable")


def _primary_candidate(candidates):
    ranked = []
    for item in candidates:
        index = int(item.get("index", 0))
        tag = str(item.get("tag") or "")
        src = str(item.get("src") or "")
        context = str(item.get("context") or "")
        if not src or _AD_WORDS.search(src) or _AD_WORDS.search(context):
            continue
        ranked.append((10 if tag == "source" else 9, -index, src))
    return max(ranked or [(0, 0, "")])[2]


def download(url: str, config: dict, part_path: Path) -> int:
    executable = str(config.get("executable") or "")
    if not executable:
        raise BrowserDownloadError("chrome-missing")
    part_path = Path(part_path)
    part_path.parent.mkdir(parents=True, exist_ok=True)
    port = int(config.get("debugPort") or 19222)
    profile = str(config.get("profile") or "E:/hub-deploy/chrome-profile")
    proxy = str(config.get("proxy") or "socks5://127.0.0.1:19050")
    args = [
        executable,
        "--headless=new",
        "--disable-gpu",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-dev-shm-usage",
        "--disable-features=DnsOverHttps",
        "--disable-sync",
        "--dns-over-https-mode=off",
        "--metrics-recording-only",
        "--no-default-browser-check",
        "--no-first-run",
        "--no-pings",
        f"--user-data-dir={profile}",
        f"--proxy-server={proxy}",
        f"--remote-debugging-port={port}",
        f"--remote-allow-origins=http://127.0.0.1:{port}",
        "about:blank",
    ]
    proc = subprocess.Popen(
        args,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    ws = None
    try:
        ws_url = _debugger_url(port, time.monotonic() + 15)
        ws = websocket.create_connection(
            ws_url, timeout=10, origin=f"http://127.0.0.1:{port}")
        sequence = 0

        def send(method, params=None):
            nonlocal sequence
            sequence += 1
            ws.send(json.dumps({"id": sequence, "method": method,
                                "params": params or {}}))

        send("Page.enable")
        send("Network.enable")
        send("Page.setDownloadBehavior", {
            "behavior": "allow", "downloadPath": str(part_path.parent)})
        send("Page.navigate", {"url": url})
        suggested = part_path.name
        current_url = url
        evaluation = None
        stream_request = None
        read_request = None
        body_request = None
        network_request_id = None
        stream = None
        deadline = time.monotonic() + int(config.get("timeoutSec") or 120)
        while time.monotonic() < deadline:
            message = json.loads(ws.recv())
            method = message.get("method")
            if os.environ.get("BROWSER_CDP_DEBUG"):
                print("CDP", method or f"response-{message.get('id')}")
            if stream_request is not None and message.get("id") == stream_request:
                if os.environ.get("BROWSER_CDP_DEBUG"):
                    print("CDP_STREAM_RESPONSE", message)
                if "error" in message:
                    raise BrowserDownloadError("chrome-stream-unavailable")
                result = message["result"]
                if "bufferedData" in result:
                    data = result["bufferedData"]
                    if data:
                        part_path.write_bytes(base64.b64decode(data))
                        break
                    send("Network.getResponseBody", {"requestId": network_request_id})
                    body_request = sequence
                else:
                    stream = result["stream"]
                    part_path.write_bytes(b"")
                    send("IO.read", {"handle": stream})
                    read_request = sequence
            elif body_request is not None and message.get("id") == body_request:
                if "error" in message:
                    raise BrowserDownloadError("chrome-empty-body")
                result = message["result"]
                data = result.get("body") or ""
                chunk = base64.b64decode(data) if result.get("base64Encoded") else data.encode()
                if not chunk:
                    raise BrowserDownloadError("chrome-empty-body")
                part_path.write_bytes(chunk)
                break
            elif read_request is not None and message.get("id") == read_request:
                if "error" in message:
                    raise BrowserDownloadError("chrome-read-failed")
                result = message["result"]
                data = result.get("data") or ""
                chunk = base64.b64decode(data) if result.get("base64Encoded") else data.encode()
                with part_path.open("ab") as handle:
                    handle.write(chunk)
                if result.get("eof"):
                    send("IO.close", {"handle": stream})
                    break
                send("IO.read", {"handle": stream})
                read_request = sequence
            elif evaluation is not None and message.get("id") == evaluation:
                raw = message.get("result", {}).get("result", {}).get("value") or "[]"
                candidates = json.loads(raw)
                target = _primary_candidate(candidates)
                if not target:
                    raise BrowserDownloadError("chrome-no-media")
                suggested = target.rsplit("/", 1)[-1].split("?")[0] or suggested
                if target != current_url:
                    current_url = target
                    send("Page.navigate", {"url": target})
                evaluation = None
            elif method == "Page.loadEventFired" and not any(
                    suffix in url.lower() for suffix in _MEDIA_SUFFIXES):
                time.sleep(2)
                send("Runtime.evaluate", {
                    "expression": "JSON.stringify(Array.from(document.querySelectorAll('video,source')).map((el,index)=>({index,tag:el.tagName.toLowerCase(),src:el.currentSrc||el.src||el.getAttribute('data-src'),context:el.id+' '+el.className})))",
                    "returnByValue": True,
                })
                evaluation = sequence
            elif method == "Network.responseReceived":
                response = message["params"]["response"]
                if response.get("url") == current_url:
                    if int(response.get("status") or 0) >= 400:
                        raise BrowserDownloadError(f"http-{int(response['status'])}")
                    network_request_id = message["params"]["requestId"]
            elif method == "Network.loadingFinished" and any(
                    suffix in current_url.lower() for suffix in _MEDIA_SUFFIXES):
                send("Network.streamResourceContent", {
                    "requestId": message["params"]["requestId"]})
                stream_request = sequence
            elif method == "Network.loadingFailed":
                error = str(message["params"].get("errorText") or "chrome-network-failed")
                if error != "net::ERR_ABORTED":
                    raise BrowserDownloadError(error)
            elif method == "Page.downloadWillBegin":
                suggested = str(message["params"].get("suggestedFilename") or suggested)
            elif method == "Page.downloadProgress":
                state = message["params"].get("state")
                if state == "canceled":
                    raise BrowserDownloadError("chrome-download-cancelled")
                if state == "completed":
                    break
        else:
            raise BrowserDownloadError("chrome-timeout")
        landed = part_path.parent / suggested
        if landed != part_path:
            landed.replace(part_path)
        return part_path.stat().st_size
    finally:
        if ws is not None:
            try:
                ws.close()
            except Exception:
                pass
        if proc.poll() is None:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
