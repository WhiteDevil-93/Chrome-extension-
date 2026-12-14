#!/usr/bin/env python3
"""sicry_hub_bridge.py — discover media via Sicry (Tor/onion), enqueue into the local hub.

Bridges two tools that never met:

  * Sicry (A:\\GoonVault\\tools\\skills\\Sicry) — searches 17 onion engines and
    fetches clearnet/onion pages over Tor. Returns page text + hyperlinks.
  * Ablierated hub (this repo) — a local download service with an authenticated
    /enqueue API. Its SERVER_SAFE lane downloads a direct media URL, or scrapes a
    video-page URL for its stream and downloads that (hub/lanes/lane2_direct.py).

Flow:  search / fetch / crawl  ->  collect URLs  ->  classify  ->  POST /enqueue.
The hub's workers do the resolving and downloading; this script only discovers and
hands off. Onion URLs ride the hub's configured SOCKS proxy (hub/config.json
socks_proxy), so a .onion item is fetched through Tor by the worker, not here.

Auth: the hub bearer token is read from the OS credential store (keyring, service
"ablierated-hub", account "token") — the same source the hub and desktop app use.
A local process sends no Origin header, which the hub's origin check permits.

Usage:
  python sicry_hub_bridge.py search "query" [--max N] [--engines a,b] [--dry-run]
  python sicry_hub_bridge.py urls URL [URL ...] [--dry-run]
  python sicry_hub_bridge.py crawl "query" [--top-n N] [--depth D] [--dry-run]

  --dry-run   discover + classify + print, enqueue nothing (default when omitted
              is dry-run; pass --enqueue to actually hand off to the hub)
  --enqueue   POST the classified URLs to the hub
  --include-images   also enqueue image/gif URLs (off by default)
  --out PATH  write one JSON object per discovered URL to PATH (JSONL)

Exit 0 on success. Prints a summary table to stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Iterable, Optional
from urllib.parse import urlsplit, urlunsplit

# ---------------------------------------------------------------------------
# Paths — Sicry lives outside this repo; the hub config lives inside it.
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parent.parent          # ablierated-media-downloader
HUB_CONFIG = REPO_ROOT / "hub" / "config.json"
SICRY_DIR = Path(os.environ.get("SICRY_DIR", r"A:\GoonVault\tools\skills\Sicry"))
KEYRING_SERVICE = "ablierated-hub"
KEYRING_ACCOUNT = "token"

# Media extensions the hub's SERVER_SAFE lane treats as a stream, not a page
# (kept in lockstep with hub/lanes/lane2_direct.py). Anything outside this set is
# a page the hub will scrape for its stream.
MEDIA_EXTS = (
    ".mp4", ".webm", ".m3u8", ".mkv", ".mov", ".m4v", ".avi", ".flv",
    ".wmv", ".m2ts", ".mts", ".ts", ".mpd", ".mp3", ".m4a", ".wav", ".flac",
    ".ogv", ".ogg", ".opus", ".mka", ".wma", ".3gp", ".ogm", ".mpg", ".mpeg", ".vob",
)
# Static assets we skip unless --include-images (page furniture, not content).
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".ico", ".bmp", ".avif")
ASSET_EXTS = (".css", ".js", ".mjs", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".map")

# URL shapes that name a video/gallery page (the hub scrapes these for a stream).
PAGE_PATTERNS = re.compile(
    r"/(?:video|videos|watch|embed|shorts|gifs|gif|clip|clips|movie|movies|stream|v|w)/?"
    r"|\?(?:v|viewkey|video_id|id)=",
    re.IGNORECASE,
)

# A bare media URL anywhere in text (Sicry's fetch strips HTML, so a <video src>
# only survives if the URL also appears as text or a link).
MEDIA_URL_RE = re.compile(
    r"https?://[^\s\"'<>]+\.(?:mp4|webm|m3u8|mkv|mov|m4v|avi|flv|wmv|m2ts|mts|ts|mpd|mp3|m4a|wav|flac|ogv|ogg|opus)(?:\?[^\s\"'<>]*)?",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Hub client
# ---------------------------------------------------------------------------

def read_hub_token() -> str:
    """The hub bearer token from the OS credential store, same source as the hub."""
    try:
        import keyring
        tok = keyring.get_password(KEYRING_SERVICE, KEYRING_ACCOUNT) or ""
        if tok:
            return tok
    except Exception as exc:  # pragma: no cover - keyring backend missing
        print(f"warn: keyring read failed ({exc}); falling back to config.json", file=sys.stderr)
    try:
        cfg = json.loads(HUB_CONFIG.read_text(encoding="utf-8"))
        return str(cfg.get("token") or "")
    except Exception:
        return ""


def read_hub_port() -> int:
    try:
        cfg = json.loads(HUB_CONFIG.read_text(encoding="utf-8"))
        return int(cfg.get("port") or 18790)
    except Exception:
        return 18790


def read_hub_socks() -> str:
    """The hub's configured Tor SOCKS address, or "" (hub/config.json)."""
    try:
        cfg = json.loads(HUB_CONFIG.read_text(encoding="utf-8"))
        return str(cfg.get("socks_proxy") or "").strip()
    except Exception:
        return ""


def hub_enqueue(port: int, token: str, job_id: str, items: list[dict], source: str) -> dict:
    """POST /enqueue. Returns the parsed hub response, or raises on transport error."""
    payload = {
        "jobId": job_id,
        "source": source,
        "items": items,
    }
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/enqueue",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            # No Origin header: the hub checks origin only when one is present.
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


# ---------------------------------------------------------------------------
# URL classification
# ---------------------------------------------------------------------------

def _path_of(url: str) -> str:
    try:
        return urlsplit(url).path.lower()
    except Exception:
        return ""


def classify(url: str) -> str:
    """'media' | 'page' | 'image' | 'asset' | 'other'.

    A bare domain (empty path or "/") is a site root, not junk: the hub fetches
    it and follows what it finds. Only static assets and images are furniture.
    """
    path = _path_of(url)
    # Strip a query string before the extension test: a signed CDN URL ends in
    # ?X-Amz-Signature=…, and the extension lives in the path.
    if any(path.endswith(ext) for ext in MEDIA_EXTS):
        return "media"
    if any(path.endswith(ext) for ext in IMAGE_EXTS):
        return "image"
    if any(path.endswith(ext) for ext in ASSET_EXTS):
        return "asset"
    # A site root (no path, or just "/") is a page worth fetching.
    if path in ("", "/"):
        return "page"
    if PAGE_PATTERNS.search(url):
        return "page"
    return "other"


def normalize(url: str) -> str:
    """Drop fragment, keep query (signed URLs need it). Lower-case the host."""
    try:
        parts = urlsplit(url.strip())
        if not parts.scheme or not parts.netloc:
            return ""
        host = parts.netloc.lower()
        return urlunsplit((parts.scheme, host, parts.path, parts.query, ""))
    except Exception:
        return ""


# ---------------------------------------------------------------------------
# Sicry integration
# ---------------------------------------------------------------------------

def import_sicry():
    if str(SICRY_DIR) not in sys.path:
        sys.path.insert(0, str(SICRY_DIR))
    try:
        import sicry  # type: ignore
        return sicry
    except Exception as exc:
        raise SystemExit(f"cannot import Sicry from {SICRY_DIR}: {exc}")


def discover_from_search(sicry, query: str, max_results: int, engines: Optional[list[str]]) -> list[dict]:
    """Search onion engines; return the result pages as 'page' candidates."""
    results = sicry.search(query, engines=engines, max_results=max_results)
    out = []
    for r in results:
        url = normalize(r.get("url") or "")
        if not url:
            continue
        out.append({
            "url": url,
            "title": r.get("title"),
            "engine": r.get("engine"),
            "confidence": r.get("confidence"),
            "origin": "search",
        })
    return out


def discover_from_fetch(sicry, url: str, include_images: bool) -> list[dict]:
    """Fetch one page over Tor; harvest its links + any media URL in the text."""
    found: list[dict] = []
    seen: set[str] = set()

    def add(u: str, title=None, origin="link"):
        nu = normalize(u)
        if not nu or nu in seen:
            return
        seen.add(nu)
        found.append({"url": nu, "title": title, "origin": origin})

    try:
        res = sicry.fetch(url)
    except Exception as exc:
        print(f"warn: fetch failed for {url}: {exc}", file=sys.stderr)
        return found
    if res.get("error"):
        print(f"warn: fetch error for {url}: {res['error']}", file=sys.stderr)
        return found

    page_title = res.get("title")
    # Hyperlinks the page committed to.
    for link in res.get("links") or []:
        href = link.get("href") if isinstance(link, dict) else None
        if href:
            add(href, link.get("text"), origin="link")
    # Media URLs that survive in the stripped text (a <video src> the link pass missed).
    for m in MEDIA_URL_RE.findall(res.get("text") or ""):
        add(m, page_title, origin="text-media")
    return found


def discover_from_crawl(sicry, query: str, top_n: int, depth: int) -> list[dict]:
    """search_and_crawl: search then spider the top-N seeds; harvest every URL seen."""
    result = sicry.search_and_crawl(query, top_n=top_n, max_depth=depth)
    found: list[dict] = []
    seen: set[str] = set()

    def add(u: str, title=None, origin="crawl"):
        nu = normalize(u)
        if not nu or nu in seen:
            return
        seen.add(nu)
        found.append({"url": nu, "title": title, "origin": origin})

    for r in result.get("search_results") or []:
        add(r.get("url") or "", r.get("title"), origin="search")
    for seed_url, crawl in (result.get("crawls") or {}).items():
        add(seed_url, origin="crawl-seed")
        # A CrawlResult carries the pages it visited and the links on them.
        for page in crawl.get("pages") or []:
            if isinstance(page, dict):
                add(page.get("url") or "", page.get("title"), origin="crawl-page")
                for link in page.get("links") or []:
                    href = link.get("href") if isinstance(link, dict) else link
                    if href:
                        add(href, origin="crawl-link")
            elif isinstance(page, str):
                add(page, origin="crawl-page")
    return found


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------

def build_items(discovered: list[dict], include_images: bool) -> tuple[list[dict], dict]:
    """Dedupe, classify, filter, and shape into hub ItemInput rows.

    Returns (items, stats). Items are SERVER_SAFE by default; the hub downloads a
    direct media URL or scrapes a page URL for its stream.
    """
    stats = {"discovered": len(discovered), "media": 0, "page": 0, "image": 0,
             "asset": 0, "other": 0, "queued": 0, "skipped": 0}
    seen: set[str] = set()
    items: list[dict] = []

    for d in discovered:
        url = d.get("url")
        if not url:
            continue
        kind = classify(url)
        stats[kind] = stats.get(kind, 0) + 1

        if kind == "asset":
            stats["skipped"] += 1
            continue
        if kind == "image" and not include_images:
            stats["skipped"] += 1
            continue
        # "media", "page" and "other" all go to the hub: it downloads a direct
        # media URL or scrapes anything else for a stream, and fails gracefully
        # on a URL that turns out to be neither. Only furniture is dropped here.

        if url in seen:
            stats["skipped"] += 1
            continue
        seen.add(url)

        item = {
            "itemId": uuid.uuid5(uuid.NAMESPACE_URL, url).hex,
            "url": url,
            "laneTag": "server-safe",
            "pageUrl": d.get("title") and url or None,
        }
        # Onion items carry their own exit. The hub's env fallback exists, but
        # a per-item proxy survives a hub started without the config wiring,
        # and it names the route in the row itself (measured 2026-12-14:
        # bridge-enqueued onion items recorded DNSError from the worker's
        # direct fallback while the Tor attempt was the one that timed out).
        if ".onion" in (urlsplit(url).netloc or "").lower():
            socks = read_hub_socks()
            if socks:
                item["proxy"] = socks if socks.startswith("socks5") else f"socks5h://{socks}"
        # A naming hint keeps the hub's output legible.
        if d.get("title"):
            item["namingHint"] = str(d["title"])[:120]
        items.append(item)

    stats["queued"] = len(items)
    return items, stats


def main() -> int:
    ap = argparse.ArgumentParser(description="Sicry -> hub media bridge")
    sub = ap.add_subparsers(dest="mode", required=True)

    p_search = sub.add_parser("search", help="search onion engines, harvest result pages")
    p_search.add_argument("query")
    p_search.add_argument("--max", type=int, default=20, dest="max_results")
    p_search.add_argument("--engines", default="", help="comma-separated engine names")

    p_urls = sub.add_parser("urls", help="fetch given URLs, harvest their links + media")
    p_urls.add_argument("urls", nargs="+")

    p_crawl = sub.add_parser("crawl", help="search_and_crawl, harvest every URL seen")
    p_crawl.add_argument("query")
    p_crawl.add_argument("--top-n", type=int, default=3)
    p_crawl.add_argument("--depth", type=int, default=2)

    for p in (p_search, p_urls, p_crawl):
        p.add_argument("--dry-run", action="store_true", help="discover + print, enqueue nothing")
        p.add_argument("--enqueue", action="store_true", help="POST to the hub")
        p.add_argument("--include-images", action="store_true")
        p.add_argument("--out", default="", help="write discovered URLs as JSONL to PATH")
        p.add_argument("--job-id", default="", help="hub jobId (default: generated)")

    args = ap.parse_args()

    sicry = import_sicry()

    # ---- discover ----
    discovered: list[dict] = []
    if args.mode == "search":
        engines = [e.strip() for e in args.engines.split(",") if e.strip()] or None
        discovered = discover_from_search(sicry, args.query, args.max_results, engines)
    elif args.mode == "urls":
        for u in args.urls:
            discovered.extend(discover_from_fetch(sicry, u, args.include_images))
    elif args.mode == "crawl":
        discovered = discover_from_crawl(sicry, args.query, args.top_n, args.depth)

    # ---- classify + filter ----
    items, stats = build_items(discovered, args.include_images)

    # ---- JSONL out ----
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            for d in discovered:
                rec = dict(d)
                rec["kind"] = classify(d.get("url") or "")
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    # ---- report ----
    print(f"mode={args.mode}  discovered={stats['discovered']}  "
          f"media={stats['media']}  page={stats['page']}  image={stats['image']}  "
          f"asset={stats['asset']}  other={stats['other']}  skipped={stats['skipped']}")
    print(f"would-enqueue={stats['queued']}")
    for it in items[:40]:
        print(f"  [{classify(it['url']):5}] {it['url']}")
    if len(items) > 40:
        print(f"  ... and {len(items) - 40} more")

    # ---- enqueue ----
    do_enqueue = args.enqueue and not args.dry_run
    if not do_enqueue:
        print("\n(dry-run: nothing enqueued. pass --enqueue to hand off to the hub)")
        return 0

    if not items:
        print("\nnothing to enqueue")
        return 0

    token = read_hub_token()
    if not token:
        print("error: no hub token in keyring or config.json", file=sys.stderr)
        return 1
    port = read_hub_port()
    job_id = args.job_id or f"sicry-{int(time.time())}-{uuid.uuid4().hex[:6]}"

    try:
        resp = hub_enqueue(port, token, job_id, items, source="sicry-bridge")
    except Exception as exc:
        print(f"error: enqueue failed: {exc}", file=sys.stderr)
        return 1

    accepted = resp.get("items") or []
    print(f"\nenqueued job {resp.get('jobId')}  status={resp.get('status')}  "
          f"duplicate={resp.get('duplicate')}  items={len(accepted)}")
    for a in accepted[:20]:
        print(f"  {a.get('itemId', '')[:12]}  {a.get('status')}  {a.get('finalName')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())