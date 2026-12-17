"""Download one media URL with isolated headless Chrome and CDP."""

from __future__ import annotations

import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path

import websocket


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
        deadline = time.monotonic() + int(config.get("timeoutSec") or 120)
        while time.monotonic() < deadline:
            message = json.loads(ws.recv())
            method = message.get("method")
            if os.environ.get("BROWSER_CDP_DEBUG"):
                print("CDP", method or f"response-{message.get('id')}")
            if method == "Network.responseReceived":
                response = message["params"]["response"]
                if response.get("url") == url and int(response.get("status") or 0) >= 400:
                    raise BrowserDownloadError(f"http-{int(response['status'])}")
            elif method == "Network.loadingFailed":
                error = str(message["params"].get("errorText") or "chrome-network-failed")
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
