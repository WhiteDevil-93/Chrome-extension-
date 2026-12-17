"""Render a page in isolated headless Chrome through the desktop Tor daemon."""

from __future__ import annotations

import json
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
        self.video_objects = []
        self._json_script = None

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        self.stack.append((tag, values))
        if tag == "script" and values.get("type", "").lower() == "application/ld+json":
            self._json_script = []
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
        if tag == "script":
            self._json_script = None

    def handle_data(self, data):
        if self._json_script is not None:
            self._json_script.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self._json_script is not None:
            try:
                value = json.loads("".join(self._json_script))
            except json.JSONDecodeError:
                value = None
            self.video_objects.extend(_find_video_objects(value))
            self._json_script = None
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break


def _find_video_objects(value):
    if isinstance(value, list):
        for child in value:
            yield from _find_video_objects(child)
    elif isinstance(value, dict):
        kind = value.get("@type")
        if kind == "VideoObject" or isinstance(kind, list) and "VideoObject" in kind:
            yield value
        for child in value.values():
            if isinstance(child, (dict, list)):
                yield from _find_video_objects(child)


def extract_primary_video_url(page_html: str, page_url: str) -> str | None:
    parser = _PrimaryVideoParser()
    parser.feed(page_html or "")
    for video in parser.video_objects:
        src = video.get("contentUrl")
        if isinstance(src, str) and src and not _AD_WORDS.search(src):
            return urljoin(page_url, src)
    return None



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
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return proc.stdout if proc.returncode == 0 else ""
