#!/usr/bin/env python3
"""Mass gif/image pull: discover animated media on the repo's gif-site lanes
and hand it to the hub for download (or write a batch file).

One adapter per site, measured 2026-12-12:

  redgifs   api.redgifs.com temporary-auth search. ``urls.hd`` is the clip
            (media.redgifs.com/<Name>.mp4); anonymous reads work end to end.
  sexcom    www.sex.com listing pages. The flight payload names the animated
            items as WebP URIs, but measured 2026-12-12 both configured image
            CDNs are dead (images.sxccdn.com 307s to an "Invalid resource" API
            Gateway; imagex1.sx.cdn.live 404s for every client, the real
            browser included). What answers anonymously is the item's preview
            clip: videos2.sex.com/<id>/preview_240p.mp4, HTTP 200.
  pmvhaven  pmvhaven.com ``/stream/<slug>`` pages. The ``__NUXT_DATA__`` SSR
            payload names the bucket's mp4 and HLS master outright
            (pmvhavencloud.s3.eu-west-par.io.cloud.ovh.net), anonymous GET 200.

Adding a site is a new adapter function here plus an allowlist entry in
widepipe/targets.toml — the scraper's one door refuses everything else.

Usage:
  python scripts/mass_gif_pull.py --site redgifs --search armpits --limit 10 --hub
  python scripts/mass_gif_pull.py --site sexcom --seed https://www.sex.com/en/gifs --limit 20
  python scripts/mass_gif_pull.py --site pmvhaven --limit 3 --dry-run
  python scripts/mass_gif_pull.py --site all --search cuck --out batch.txt

The hub lane needs no Origin header, only ``Authorization: Bearer <token>``;
the token lives in the OS keyring (service ``ablierated-hub``), the port in
hub/config.json. ``--dry-run`` discovers and lists without touching disk.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

ADAPTERS_PATH = Path(__file__).resolve().parent.parent / "adapters.json"


def _site(name: str) -> dict:
    """One adapter entry from the shared knowledge base (Phase 2 of
    docs/VDH-PARITY-PLAN.md): site facts live in adapters.json, read by this
    script and by the extension's capture lane, so they cannot drift."""
    sites = json.loads(ADAPTERS_PATH.read_text(encoding="utf-8"))["sites"]
    return sites[name]

REPO_ROOT = Path(__file__).resolve().parent.parent
HUB_CONFIG = REPO_ROOT / "hub" / "config.json"
DEFAULT_DELAY = 1.0  # seconds between page/API fetches; the pacer's little sibling


# ---------------------------------------------------------------- fetch layer

def fetch(url: str, *, headers: dict | None = None, timeout: int = 20,
          binary: bool = False):
    """One GET through a plain client. Raises on non-2xx with the status named."""
    req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read()
        status = resp.status
    if not (200 <= status < 300):
        raise RuntimeError(f"{url} answered {status}")
    return body if binary else body.decode("utf-8", errors="replace")


def pace(delay: float) -> None:
    if delay > 0:
        time.sleep(delay + random.uniform(0, delay * 0.5))


# ---------------------------------------------------------------- item shape

def make_item(site: str, url: str, *, title: str = "", page_url: str = "",
              referer: str = "", width: int | None = None,
              height: int | None = None, duration_sec: float | None = None,
              kind: str = "") -> dict:
    """One discovered asset, in the shape the hub's ItemInput metadata carries."""
    metadata = {"site": site, "discoveredBy": "mass-gif-pull"}
    if title:
        metadata["title"] = title[:200]
    if width:
        metadata["width"] = width
    if height:
        metadata["height"] = height
    if duration_sec:
        metadata["durationSec"] = duration_sec
    return {
        "itemId": hashlib.sha1(url.encode("utf-8")).hexdigest()[:16],
        "url": url,
        "namingHint": (title or url.rsplit("/", 1)[-1])[:120],
        "referer": referer or page_url or None,
        "pageUrl": page_url or None,
        "metadata": metadata,
        "kind": kind,
    }


# ---------------------------------------------------------------- adapters

def _collect_strings(node, out: list[str]) -> None:
    """Every string in a nested JSON structure — the Nuxt devalue shape."""
    if isinstance(node, str):
        out.append(node)
    elif isinstance(node, list):
        for child in node:
            _collect_strings(child, out)
    elif isinstance(node, dict):
        for child in node.values():
            _collect_strings(child, out)

def pull_redgifs(terms: list[str], limit: int, delay: float) -> list[dict]:
    """RedGifs search -> urls.hd clips. Temporary auth, no account."""
    items: list[dict] = []
    api = _site("redgifs")["api"]
    token_body = json.loads(fetch(f"{api['base']}{api['token_path']}",
                                  headers={"accept": "application/json"}))
    token = token_body.get("token")
    if not token:
        raise RuntimeError("temporary auth returned no token")
    auth = {"accept": "application/json", "authorization": f"Bearer {token}"}
    for term in terms:
        if len(items) >= limit:
            break
        page = 1
        while len(items) < limit:
            query = urllib.parse.urlencode(
                {"count": min(100, limit - len(items) + 6), "search": term, "page": page})
            body = json.loads(fetch(f"{api['base']}{api['search_path']}?{query}",
                                    headers=auth))
            for gif in body.get("gifs") or []:
                urls = gif.get("urls") or {}
                field = api["media_json_path"].split(".")[-1]
                media = urls.get(field) or urls.get("sd")
                if not media:
                    continue
                slug = gif.get("id") or media.rsplit("/", 1)[-1]
                redgifs = _site("redgifs")
                host = f"https://{redgifs['hosts'][0]}"
                items.append(make_item(
                    "redgifs", media, title=slug,
                    page_url=f"{host}{redgifs['page_patterns'][0]}{slug}",
                    referer=f"{host}/",
                    width=gif.get("width"), height=gif.get("height"),
                    duration_sec=gif.get("duration"), kind="gif"))
                if len(items) >= limit:
                    break
            pages = body.get("pages") or 1
            if page >= pages:
                break
            page += 1
            pace(delay)
    return items


def _sexcom_items_from_html(html: str) -> list[dict]:
    """The listing's flight payload: {"id":N,...,"uri":"/images/...webp","title":...}.

    Measured 2026-12-12: the animated items' WebP URIs resolve on neither
    images.sxccdn.com (307 -> an API Gateway that answers "Invalid resource")
    nor imagex1.sx.cdn.live (404 for every client, the user's real browser
    included — 0 of 40 loaded). What does answer, anonymously, is the item's
    preview clip on videos2.sex.com: <id>/preview_240p.mp4, HTTP 200.
    """
    found: list[dict] = []
    pattern = re.compile(
        r'\\?"id\\?":(\d+)[^{}]*?\\?"uri\\?":\\?"(/images/[^"\\]+?\.(?:webp|gif|png|jpe?g))\\?"'
        r'[^{}]*?\\?"title\\?":\\?"([^"\\]{0,200})\\?"', re.S)
    for match in pattern.finditer(html):
        found.append({"id": match.group(1), "uri": match.group(2),
                      "title": match.group(3)})
    if not found:
        for match in re.finditer(
                r'\\?"uri\\?":\\?"(/images/[^"\\]+?\.(?:webp|gif|png|jpe?g))\\?"', html):
            found.append({"id": "", "uri": match.group(1), "title": ""})
    return found


def pull_sexcom(seeds: list[str], limit: int, delay: float,
                include_webp: bool = False) -> list[dict]:
    """Sex.com listing pages -> preview clips (videos2.sex.com) by default.

    --include-webp also emits the animated items' own URIs on
    imagex1.sx.cdn.live; they are the site's configured address and will work
    the day that CDN serves again, but today every one of them 404s.
    """
    items: list[dict] = []
    seen: set[str] = set()
    for seed in seeds:
        if len(items) >= limit:
            break
        try:
            html = fetch(seed)
        except RuntimeError as error:
            print(f"  skip {seed}: {error}", file=sys.stderr)
            continue
        for entry in _sexcom_items_from_html(html):
            item_id, uri = entry["id"], entry["uri"]
            title = entry["title"] or uri.rsplit("/", 1)[-1]
            if item_id:
                sexcom = _site("sexcom")
                preview = sexcom["preview_template"].format(id=item_id)
                if preview not in seen:
                    seen.add(preview)
                    items.append(make_item(
                        "sexcom", preview, title=title, page_url=seed,
                        referer="https://www.sex.com/", kind="video"))
            if include_webp:
                webp = sexcom["webp_template"].format(uri=uri)
                if webp not in seen:
                    seen.add(webp)
                    items.append(make_item(
                        "sexcom", webp, title=title, page_url=seed,
                        referer="https://www.sex.com/", kind="gif"))
            if len(items) >= limit:
                break
        pace(delay)
    return items


def pull_pmvhaven(limit: int, delay: float, slugs: list[str] | None = None) -> list[dict]:
    """PMVHaven /stream pages -> the bucket's mp4 (+ thumbnail webp)."""
    items: list[dict] = []
    if not slugs:
        home = fetch("https://pmvhaven.com/")
        slugs = sorted(set(re.findall(r'/video/([a-z0-9-]+)', home)))[:limit + 4]
        pace(delay)
    for slug in slugs:
        if len(items) >= limit:
            break
        page_url = f"https://pmvhaven.com/stream/{slug}"
        try:
            html = fetch(page_url)
        except RuntimeError as error:
            print(f"  skip {page_url}: {error}", file=sys.stderr)
            continue
        payload = re.search(
            r'<script type="application/json" data-nuxt-data="nuxt-app"[^>]*>(.*?)</script>',
            html, re.S)
        if not payload:
            print(f"  skip {page_url}: no __NUXT_DATA__ payload", file=sys.stderr)
            pace(delay)
            continue
        # The payload is Nuxt devalue JSON: a flat table with index references,
        # and slashes escaped as \u002F — regex over the raw text stops at the
        # backslash, so decode through json and walk the strings instead.
        try:
            decoded = json.loads(payload.group(1))
        except ValueError:
            print(f"  skip {page_url}: payload is not JSON", file=sys.stderr)
            pace(delay)
            continue
        strings: list[str] = []
        _collect_strings(decoded, strings)
        for media in sorted({s for s in strings
                             if s.startswith("https://pmvhavencloud.s3")
                             and s.endswith(".mp4")}):
            items.append(make_item("pmvhaven", media, title=slug, page_url=page_url,
                                   referer="https://pmvhaven.com/", kind="video"))
        for thumb in sorted({s for s in strings
                             if "/thumbnails/" in s and s.endswith(".webp")})[:1]:
            items.append(make_item("pmvhaven", thumb, title=f"{slug}-thumb",
                                   page_url=page_url, referer="https://pmvhaven.com/",
                                   kind="image"))
        if len(items) >= limit:
            break
        pace(delay)
    return items[:limit]


SITES = {
    "redgifs": lambda args: pull_redgifs(args.search or [""], args.limit, args.delay),
    "sexcom": lambda args: pull_sexcom(
        args.seed or ["https://www.sex.com/en/gifs"], args.limit, args.delay,
        include_webp=args.include_webp),
    "pmvhaven": lambda args: pull_pmvhaven(args.limit, args.delay),
}


# ---------------------------------------------------------------- delivery

def hub_token() -> str:
    try:
        import keyring
        token = keyring.get_password("ablierated-hub", "token")
        if token:
            return token
    except Exception:
        pass
    raise RuntimeError("no hub token: keyring service 'ablierated-hub' unreadable; "
                       "pass --token")


def hub_port() -> int:
    try:
        return int(json.loads(HUB_CONFIG.read_text(encoding="utf-8")).get("port", 18790))
    except (OSError, ValueError):
        return 18790


def enqueue(items: list[dict], port: int, token: str, job_id: str) -> dict:
    """POST /enqueue. The hub dedupes by itemId; a re-run is a no-op, not a pile."""
    payload = {
        "jobId": job_id,
        "source": "mass-gif-pull",
        "items": [{k: v for k, v in item.items() if k != "kind"} for item in items],
    }
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/enqueue",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def write_batch(items: list[dict], path: Path) -> None:
    lines = ["# mass-gif-pull batch — one URL per line; metadata in the comment"]
    for item in items:
        meta = item.get("metadata") or {}
        lines.append(f"# {meta.get('site','?')} {item['namingHint']} "
                     f"kind={item.get('kind','?')} page={item.get('pageUrl') or '-'}")
        lines.append(item["url"])
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


# ---------------------------------------------------------------- cli

def main(argv: list[str] | None = None) -> int:
    # The Windows console default (cp1252) cannot print a URL or title with a
    # stray unicode codepoint; the report must never die on its own output.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--site", choices=[*SITES, "all"], default="all",
                        help="which adapter(s) to run (default: all)")
    parser.add_argument("--search", action="append", default=[],
                        help="redgifs: a search term (repeatable)")
    parser.add_argument("--seed", action="append", default=[],
                        help="sexcom: a listing page URL (repeatable; default /en/gifs)")
    parser.add_argument("--limit", type=int, default=25,
                        help="max items per site (default 25)")
    parser.add_argument("--delay", type=float, default=DEFAULT_DELAY,
                        help="seconds between fetches (default %(default)s)")
    parser.add_argument("--out", metavar="FILE", help="write a URL batch file")
    parser.add_argument("--hub", action="store_true",
                        help="enqueue to the local hub instead of writing a file")
    parser.add_argument("--token", help="hub token (default: keyring 'ablierated-hub')")
    parser.add_argument("--hub-port", type=int, default=0,
                        help="hub port (default: hub/config.json)")
    parser.add_argument("--include-webp", action="store_true",
                        help="sexcom: also emit the animated items' imagex1 WebP "
                             "URIs (404 today; for the day the CDN serves again)")
    parser.add_argument("--dry-run", action="store_true",
                        help="discover and list only")
    parser.add_argument("--job-id", help="hub jobId (default: mass-gif-<date>-<site>)")
    args = parser.parse_args(argv)

    sites = list(SITES) if args.site == "all" else [args.site]
    all_items: list[dict] = []
    for site in sites:
        try:
            items = SITES[site](args)
        except Exception as error:  # one site failing is not the run failing
            print(f"[{site}] discovery failed: {error}", file=sys.stderr)
            continue
        kinds = {}
        for item in items:
            kinds[item.get("kind", "?")] = kinds.get(item.get("kind", "?"), 0) + 1
        print(f"[{site}] {len(items)} items " +
              " ".join(f"{k}={v}" for k, v in sorted(kinds.items())))
        all_items.extend(items)

    if not all_items:
        print("nothing discovered; nothing written")
        return 3

    if args.dry_run:
        for item in all_items:
            print(f"  {item.get('kind','?'):5} {item['url']}")
        return 0

    if args.hub:
        token = args.token or hub_token()
        port = args.hub_port or hub_port()
        job_id = args.job_id or f"mass-gif-{time.strftime('%Y%m%d')}-{'-'.join(sites)}"
        result = enqueue(all_items, port, token, job_id)
        accepted = [it for it in result.get("items", [])]
        print(f"hub     jobId={result.get('jobId')} status={result.get('status')} "
              f"duplicate={result.get('duplicate')} items={len(accepted)}")
        for item in accepted[:10]:
            print(f"  {item['itemId']}  {item.get('finalName') or '?'}  {item['status']}")
        return 0

    out = Path(args.out) if args.out else REPO_ROOT / "media-out" / "mass-gif-batch.txt"
    write_batch(all_items, out)
    print(f"batch     {out}  ({len(all_items)} items)")
    return 0


if __name__ == "__main__":
    sys.exit(main())