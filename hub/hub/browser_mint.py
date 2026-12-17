"""Render a page in isolated headless Chrome through the desktop Tor daemon."""

from __future__ import annotations

import re
import subprocess
from html.parser import HTMLParser
from urllib.parse import urljoin

_MEDIA_SUFFIXES = (".mp4", ".webm", ".m4v", ".mkv", ".m3u8", ".mpd")
_AD_WORDS = re.compile(
    r"(?:^|[^a-z])(ad|ads|advert|advertisement|advertising|banner|preroll|midroll|"
    r"promo|promoted|sponsor|sponsored|tracking|doubleclick|rawforfans)(?:[^a-z]|$)",
    re.IGNORECASE,
)


class _PrimaryVideoParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = []
        self.candidates = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        self.stack.append((tag, values))
        if tag not in ("video", "source"):
            return
        src = values.get("src") or values.get("data-src")
        if not src or not any(suffix in src.lower() for suffix in _MEDIA_SUFFIXES):
            return
        context = " ".join(
            f"{attrs_.get('id', '')} {attrs_.get('class', '')}"
            for _tag, attrs_ in self.stack
        )
        self.candidates.append((len(self.candidates), tag, values, src, context))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if self.stack:
            self.stack.pop()

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break


def extract_primary_video_url(page_html: str, page_url: str) -> str | None:
    parser = _PrimaryVideoParser()
    parser.feed(page_html or "")
    ranked = []
    for index, tag, attrs, src, context in parser.candidates:
        if _AD_WORDS.search(context) or _AD_WORDS.search(src):
            continue
        score = 10 if tag == "source" else 9
        try:
            area = int(attrs.get("width", 0)) * int(attrs.get("height", 0))
        except (TypeError, ValueError):
            area = 0
        score += min(area // 100000, 5)
        ranked.append((score, -index, urljoin(page_url, src)))
    if not ranked:
        return None
    ranked.sort(reverse=True)
    return ranked[0][2]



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
