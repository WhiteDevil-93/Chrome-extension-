"""Render a page in isolated headless Chrome through the desktop Tor daemon."""

from __future__ import annotations

import subprocess


def render(page: str, config: dict, *, runner=subprocess.run) -> str:
    executable = str(config.get("executable") or "")
    if not page or not executable:
        return ""
    profile = str(config.get("profile") or "E:/hub-deploy/chrome-profile")
    proxy = str(config.get("proxy") or "socks5://127.0.0.1:19050")
    timeout = int(config.get("timeoutSec") or 45)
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
        "--dump-dom",
        "--virtual-time-budget=10000",
        page,
    ]
    try:
        proc = runner(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return proc.stdout if proc.returncode == 0 else ""
