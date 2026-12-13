"""Pre-verified site catalog + discovery for crawl plans.

The premade methods live in ``scripts/mass_gif_pull.py`` (one adapter per
site, measured 2026-12-12) and the site facts in ``adapters.json`` — the
shared knowledge base the CLI and the capture lane both read, so they cannot
drift. This module is the click-layer on top: what each ready site yields,
which parameters its adapter accepts, and how to run that adapter on demand
so a plan can be created from the console instead of a command line.

``SURVEYED`` carries the rest of the capability table (23-site survey,
2026-12-12, rt-harness card jcard-eb533e3a8c94) for display: sites with a
known verdict but no premade hub adapter yet.
"""

from __future__ import annotations

import importlib.util
import json
import re
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
ADAPTERS_PATH = REPO_ROOT / "adapters.json"
PULL_SCRIPT = REPO_ROOT / "scripts" / "mass_gif_pull.py"

# Operator-facing knowledge per ready site: what the premade method yields and
# what each parameter means. The measured facts themselves live in
# adapters.json + the mass_gif_pull docstrings; do not restate them here.
SITE_INFO: dict[str, dict[str, Any]] = {
    "pmvhaven": {
        "name": "PMV Haven",
        "status": "working",
        "yields": "Full videos — the watch page's SSR payload names the bucket's original mp4 outright, anonymous 200. Thumbnails included.",
        "params": {
            "slugs": {
                "type": "urls", "label": "Specific videos (optional)",
                "hint": "pmvhaven.com/video/<slug> URLs or bare slugs, one per line. Empty = newest videos from the home page.",
            },
            "limit": {"type": "int", "label": "How many videos", "default": 10, "min": 1, "max": 50},
            "quality": {
                "type": "choice", "label": "Size", "default": "original",
                "choices": ["original", "1080p", "720p", "480p", "360p"],
                "hint": "original = the bucket mp4 (highest quality). The others are the site's HLS leaves, named in the watch page's payload; a video with no leaf at that size keeps its original mp4. The hub's HLS path merges the leaves.",
            },
        },
    },
    "redgifs": {
        "name": "RedGifs",
        "status": "working",
        "yields": "HD clips from search — api.redgifs.com temporary auth, anonymous end to end (urls.hd mp4).",
        "params": {
            "search": {
                "type": "list", "label": "Search terms",
                "hint": "One per line. Each term is searched and paginated up to the limit.",
            },
            "limit": {"type": "int", "label": "How many clips", "default": 10, "min": 1, "max": 50},
        },
    },
    "sexcom": {
        "name": "Sex.com",
        "status": "degraded",
        "yields": "Listing pages → preview clips (videos2.sex.com). The animated items' own WebP CDNs are dead (measured 2026-12-12), so the preview clip is what answers anonymously.",
        "params": {
            "seeds": {
                "type": "urls", "label": "Category listing pages",
                "default": ["https://www.sex.com/en/gifs"],
                "hint": "One per line. Empty = the gifs index.",
            },
            "limit": {"type": "int", "label": "How many clips", "default": 10, "min": 1, "max": 50},
            "includeWebp": {
                "type": "bool", "label": "Also emit the WebP URIs", "default": False,
                "hint": "404 today; for the day the configured CDN serves again.",
            },
        },
    },
}

# The capability table for sites whose verdict is known but whose method is
# not a premade hub adapter yet (survey 2026-12-12). Displayed, not clickable.
SURVEYED: list[dict[str, str]] = [
    {"id": "faphouse", "name": "Faphouse / fhaccess", "tier": "A trailer · C full",
     "yields": "Free-tier trailers taken headless (4K proven via the fhaccess skin); full videos are entitlement-gated (fanclub/VOD) — session ride only."},
    {"id": "xhamster", "name": "xHamster", "tier": "A",
     "yields": "bypass.py branch + quality/url JSON; bare client passes; HLS with quality variants."},
    {"id": "civitai", "name": "Civitai", "tier": "A",
     "yields": "Dedicated bypass.py branch (model images/videos); bare client passes."},
    {"id": "hypnotube", "name": "Hypnotube", "tier": "A",
     "yields": "Dedicated bypass.py branch; redirects, then branch."},
    {"id": "eporner", "name": "ePorner", "tier": "A",
     "yields": "Direct MP4, bare client passes — generic discovery + grab."},
    {"id": "tnaflix", "name": "Tnaflix", "tier": "A",
     "yields": "Direct signed MP4 (token in query), bare client passes — grab as-is."},
    {"id": "xvideos", "name": "xVideos / porn.com", "tier": "A untested",
     "yields": "No site branch; AVN mediaDefinitions may ride the generic JSON lane — untested."},
    {"id": "aylo", "name": "Pornhub / RedTube / YouPorn", "tier": "B",
     "yields": "Aylo stack cuts bare curl at connection level — needs curl_cffi impersonation or a browser ride."},
    {"id": "challenge", "name": "Spankbang / BoyfriendTV", "tier": "B",
     "yields": "Cloudflare managed challenge — real browser tab only."},
    {"id": "entitlement", "name": "OnlyFans / JustFor.Fans", "tier": "C",
     "yields": "Entitlement platforms — media is a logged-in session ride; headless gets nothing."},
    {"id": "motherless", "name": "Motherless", "tier": "D",
     "yields": "Dead — NXDOMAIN at the .com TLD."},
]

_PullModule = None


def _load_pull():
    """Import scripts/mass_gif_pull.py — the premade methods — without package coupling."""
    global _PullModule
    if _PullModule is None:
        spec = importlib.util.spec_from_file_location("mass_gif_pull", PULL_SCRIPT)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"cannot load {PULL_SCRIPT}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _PullModule = module
    return _PullModule


def _adapters() -> dict[str, dict]:
    try:
        return json.loads(ADAPTERS_PATH.read_text(encoding="utf-8"))["sites"]
    except (OSError, ValueError, KeyError):
        return {}


def catalog() -> list[dict]:
    """The ready sites, in display order, with hosts from the shared knowledge base."""
    adapters = _adapters()
    out: list[dict] = []
    for site_id, info in SITE_INFO.items():
        entry: dict[str, Any] = {"id": site_id}
        entry.update(info)
        entry["hosts"] = (adapters.get(site_id) or {}).get("hosts", [])
        out.append(entry)
    return out


def surveyed() -> list[dict]:
    return SURVEYED


_SLUG_RE = re.compile(r"/(?:video|stream)/([a-z0-9][a-z0-9-]*)", re.IGNORECASE)
_SLUG_ONLY_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$", re.IGNORECASE)


def _pmv_slugs(raw: Any) -> list[str]:
    """Accept /video/ or /stream/ URLs, or bare slugs; return unique slugs."""
    out: list[str] = []
    seen: set[str] = set()
    for entry in raw if isinstance(raw, list) else ([] if raw is None else [raw]):
        text = str(entry or "").strip()
        if not text:
            continue
        match = _SLUG_RE.search(text)
        slug = match.group(1) if match else (text if _SLUG_ONLY_RE.match(text) else "")
        if slug and slug.lower() not in seen:
            seen.add(slug.lower())
            out.append(slug)
    return out[:50]


_PMV_BUCKET = "https://pmvhavencloud.s3.eu-west-par.io.cloud.ovh.net"
# The watch page's SSR payload names the HLS leaves, \u002F-escaped:
# <bucket>/<video-id>/<rendition-id>_<size>.m3u8. The rendition id is its own
# hash — nothing about it is derivable from the mp4's name, so the quality
# leaf has to be read off the page (measured 2026-12-13).
_PMV_LEAF_RE = re.compile(
    r"https:\\u002F\\u002Fpmvhavencloud\.s3\.eu-west-par\.io\.cloud\.ovh\.net"
    r"\\u002F([0-9a-f]{24})\\u002F([0-9a-f]{24})_(\d{3,4}p)\.m3u8"
)


def _pmv_fetch_page(url: str) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read().decode("utf-8", "replace")


def _pmv_leaf_for_quality(page_html: str, quality: str) -> str | None:
    """The leaf URL for one size, or None when the page names no leaf at it."""
    for video_id, rendition_id, size in _PMV_LEAF_RE.findall(page_html):
        if size == quality:
            return f"{_PMV_BUCKET}/{video_id}/{rendition_id}_{quality}.m3u8"
    return None


def validate_params(site_id: str, raw: Any) -> dict:
    """Coerce user params against the catalog schema. Raises ValueError when
    the site is unknown or a choice is invalid; ints clamp, lists de-dup."""
    info = SITE_INFO.get(site_id)
    if not info:
        raise ValueError(f"unknown site: {site_id}")
    raw = raw if isinstance(raw, dict) else {}
    out: dict[str, Any] = {}
    for key, spec in info["params"].items():
        ptype = spec["type"]
        value = raw.get(key, spec.get("default"))
        if ptype == "int":
            try:
                number = int(value)
            except (TypeError, ValueError):
                number = int(spec.get("default", spec["min"]))
            out[key] = max(int(spec["min"]), min(int(spec["max"]), number))
        elif ptype in ("list", "urls"):
            entries = value if isinstance(value, list) else ([] if value in (None, "") else [value])
            cleaned: list[str] = []
            for entry in entries:
                for line in str(entry or "").splitlines():
                    line = line.strip()
                    if line and line not in cleaned:
                        cleaned.append(line)
            if not cleaned and spec.get("default"):
                cleaned = [str(d) for d in spec["default"]]
            out[key] = cleaned[:20]
        elif ptype == "bool":
            out[key] = value if isinstance(value, bool) else str(value).lower() in ("1", "true", "yes", "on")
        elif ptype == "choice":
            choices = [str(c) for c in spec["choices"]]
            picked = str(value or spec.get("default") or choices[0]).lower()
            if picked not in choices:
                raise ValueError(f"{key}: pick one of {', '.join(choices)}")
            out[key] = picked
    return out


def discover(site_id: str, params: dict) -> list[dict]:
    """Run the premade adapter for one site. Returns make_item-shaped dicts;
    raises when the site is unknown or the adapter fails (network included)."""
    pull = _load_pull()
    limit = int(params.get("limit", 10))
    delay = pull.DEFAULT_DELAY
    if site_id == "redgifs":
        terms = [str(t).strip() for t in (params.get("search") or []) if str(t).strip()] or [""]
        return pull.pull_redgifs(terms, limit, delay)
    if site_id == "sexcom":
        seeds = [str(s).strip() for s in (params.get("seeds") or []) if str(s).strip()] or ["https://www.sex.com/en/gifs"]
        return pull.pull_sexcom(seeds, limit, delay, include_webp=bool(params.get("includeWebp")))
    if site_id == "pmvhaven":
        items = pull.pull_pmvhaven(limit, delay, slugs=_pmv_slugs(params.get("slugs")) or None)
        quality = str(params.get("quality") or "original").lower()
        if quality != "original":
            for item in items:
                if item.get("kind") != "video":
                    continue
                page_url = item.get("pageUrl")
                leaf = None
                if page_url:
                    try:
                        leaf = _pmv_leaf_for_quality(_pmv_fetch_page(page_url), quality)
                    except OSError:
                        leaf = None
                if leaf:
                    item["url"] = leaf
                    item["namingHint"] = f"{item.get('namingHint', '')} {quality}".strip()[:120]
                # No leaf at that size on this video: keep the original mp4 —
                # the download still succeeds at the best available quality.
        return items
    raise ValueError(f"unknown site: {site_id}")