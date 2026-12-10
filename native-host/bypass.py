"""Paywall-bypass fetcher for Ablierated Media Downloader.

Prints the full article text to stdout as JSON ({"source": ..., "text": ...}),
so the native host can relay it straight back to the extension. Tries AMP
variants, RSS feeds, archive.today, the Wayback Machine, then a cookie-free
fetch of the page itself.
"""

import json
import os
import re
import sys
from urllib.parse import parse_qsl, quote, unquote, urljoin, urlsplit, urlunsplit

import requests
from bs4 import BeautifulSoup

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

RSS_FEED_PATHS = ["/feed", "/rss", "/feed/rss", "/wp-json/wp/v2/posts"]

BOT_HEADERS = dict(HEADERS)
BOT_HEADERS["User-Agent"] = (
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
)


def soup_of(html):
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    return soup


def _browser_get(url, headers=None, timeout=20, allow_redirects=True):
    """Cloudflare checks TLS fingerprints: a bare requests client gets 403
    where a Chrome handshake passes. curl_cffi (optional pip install beside
    bs4) impersonates Chrome; without it, plain requests preserves old behavior."""
    try:
        from curl_cffi import requests as _cffi
        # Same headers either way: without them curl_cffi falls back to its own
        # default UA, which disagreed with the requests lane below.
        kwargs = {"impersonate": "chrome", "timeout": timeout,
                  "headers": headers or HEADERS, "allow_redirects": allow_redirects}
        return _cffi.get(url, **kwargs)
    except ImportError:
        return requests.get(url, headers=headers or HEADERS, timeout=timeout,
                            allow_redirects=allow_redirects)


def _origin_of(url):
    split = urlsplit(url)
    return f"{split.scheme}://{split.netloc}"


def _fetch_with_credentials(url, headers, timeout):
    """Follow redirects by hand so a credential rides only while the origin
    holds. M-33: an explicit Cookie/Authorization header survives requests'
    redirect chain, so without this a page redirecting to a third origin leaks
    the caller's jar (or the item's) to whoever that origin is."""
    original = _origin_of(url)
    current = url
    response = None
    for _ in range(6):
        hop_headers = dict(headers)
        if response is not None and _origin_of(current) != original:
            hop_headers.pop("Cookie", None)
            hop_headers.pop("Authorization", None)
        response = _browser_get(current, hop_headers, timeout, allow_redirects=False)
        if response.status_code in (301, 302, 303, 307, 308):
            location = response.headers.get("Location") if response.headers else None
            if not location:
                return response
            current = urljoin(current, location)
            continue
        return response
    return response


def text_from(soup, source):
    article = (
        soup.find("article")
        or soup.find("div", class_="article-body")
        or soup.find("div", id="story-content")
        or soup.find("main")
        or soup.body
    )
    if article is None:
        return None
    text = article.get_text(separator="\n", strip=True)
    if len(text) < 200:
        return None
    return json.dumps({"source": source, "text": text}, ensure_ascii=False)


def amp_variants(url):
    parts = urlsplit(url)
    variants = [f"{url}{'&' if parts.query else '?'}amp=1"]
    if not parts.path.rstrip("/").lower().endswith("/amp"):
        variants.append(
            urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/") + "/amp", "", ""))
        )
    return variants


def try_amp(url):
    for amp_url in amp_variants(url):
        response = _browser_get(amp_url, timeout=15)
        if response.status_code == 200 and len(response.text) > 5000:
            result = text_from(soup_of(response.text), "amp")
            if result:
                return result
    return None


def try_rss(url):
    parts = urlsplit(url)
    slug = parts.path.rsplit("/", 1)[-1].lower()
    for path in RSS_FEED_PATHS:
        feed_url = urlunsplit((parts.scheme, parts.netloc, path, "", ""))
        response = _browser_get(feed_url, timeout=15)
        if response.status_code != 200:
            continue
        soup = BeautifulSoup(response.text, "xml")
        items = soup.find_all(["item", "entry"])
        if not items:
            continue
        item = next(
            (i for i in items if slug and slug in (i.link.get_text() if i.link else "").lower()),
            items[0],
        )
        encoded = item.find("content:encoded")
        body = encoded.get_text() if encoded else item.get_text()
        if not body or len(body) < 1000:
            continue
        text = BeautifulSoup(body, "html.parser").get_text(separator="\n", strip=True)
        if len(text) > 1000:
            return json.dumps({"source": "rss", "text": text}, ensure_ascii=False)
    return None


def try_archive_today(url):
    response = _browser_get(
        "https://archive.ph/last/" + quote(url, safe=""), timeout=15
    )
    if response.status_code == 200:
        soup = soup_of(response.text)
        container = soup.find("div", class_="reader-container")
        if container is not None:
            text = container.get_text(separator="\n", strip=True)
            if len(text) >= 200:
                return json.dumps(
                    {"source": "archive.ph", "text": text}, ensure_ascii=False
                )
    return None


def try_wayback(url):
    # M-33: the archive lanes are third parties; the target URL is quoted so a
    # crafted URL cannot inject query parameters into their API, and the lane
    # is https so the URL does not cross the wire in the clear.
    availability = _browser_get(
        "https://archive.org/wayback/available?url=" + quote(url, safe=""), timeout=15
    ).json()
    closest = (availability.get("archived_snapshots") or {}).get("closest")
    if not closest:
        return None
    response = _browser_get(closest["url"], timeout=20)
    if response.status_code == 200:
        return text_from(soup_of(response.text), "web.archive.org")
    return None


def try_incognito(url):
    # A cookie-free GET sees the server-rendered full text of CSS paywalls.
    response = _browser_get(url, timeout=20)
    if response.status_code == 200:
        return text_from(soup_of(response.text), "direct")
    return None


def try_embedded_json(url):
    # Hard paywalls hydrate the full body from an embed JSON script tag.
    response = _browser_get(url, timeout=20)
    if response.status_code != 200:
        return None
    # Raw parser (not soup_of): the lane reads inline JSON out of the very
    # <script> tags soup_of would decompose.
    soup = BeautifulSoup(response.text, "html.parser")
    for script in soup.find_all("script", src=re.compile(r"article|story|content|embed", re.I)):
        try:
            data = json.loads(script.get_text())
        except (ValueError, TypeError):
            continue
        article = data.get("article") or data.get("content") or {}
        body = article.get("body") or article.get("content") or article.get("text")
        if isinstance(body, str) and len(body) > 1000:
            text = BeautifulSoup(body, "html.parser").get_text(separator="\n", strip=True)
            if len(text) > 1000:
                return json.dumps({"source": "api", "text": text}, ensure_ascii=False)
    return None


def try_bot_ua(url):
    response = _browser_get(url, headers=BOT_HEADERS, timeout=20)
    if response.status_code == 200:
        return text_from(soup_of(response.text), "bot")
    return None


def extract_media_urls(url, cookie_header=None):
    """Pull direct video sources, HLS/DASH streams, and images out of a page."""
    headers = dict(HEADERS)
    if cookie_header:
        headers["Cookie"] = cookie_header
    response = _fetch_with_credentials(url, headers, 20)
    if response.status_code != 200:
        return None
    soup = BeautifulSoup(response.text, "html.parser")

    sources = set()
    for video in soup.find_all("video"):
        if video.get("src"):
            sources.add(video["src"])
        source = video.find("source")
        if source and source.get("src"):
            sources.add(source["src"])
    for audio in soup.find_all("audio"):
        if audio.get("src"):
            sources.add(audio["src"])
        source = audio.find("source")
        if source and source.get("src"):
            sources.add(source["src"])

    streams = set(re.findall(r"https?://[^\s\"'<>]+\.m3u8[^\s\"'<>]*", response.text))
    streams |= set(re.findall(r"https?://[^\s\"'<>]+\.mpd[^\s\"'<>]*", response.text))
    streams |= set(re.findall(
        r"https?://[^\s\"'<>]+\.(?:mp3|m4a|aac|ogg|opus|flac|wav|webm)(?:\?[^\s\"'<>]*)?",
        response.text, re.I))
    # Plyr-style players (hypnotube and other MechBunny tubes) embed the mp4 in
    # inline JSON with escaped slashes: "src":"https:\/\/media...\/*.mp4?token=..."
    streams |= {m.replace("\\/", "/") for m in re.findall(
        r"https?:\\?/\\?/[^\s\"'<>]+\.mp4(?:\?[^\s\"'<>]*)?", response.text)}
    # Drop the escaped-slash duplicates: the same URL found verbatim is the only
    # form worth queueing, and the set above already holds it unescaped.
    streams = {u.replace("\\/", "/") for u in streams}

    images = {img["src"] for img in soup.find_all("img", src=True)
              if img["src"].startswith("http")}
    og_image = soup.find("meta", property="og:image")
    if og_image and og_image.get("content", "").startswith("http"):
        images.add(og_image["content"])
    images |= set(re.findall(
        r"url\([\"']?(https?://[^\s\"')]+\.(?:jpe?g|png|webp|gif|avif)[^\s\"')]*)[\"']?\)",
        response.text, re.I))

    return json.dumps(
        {"video_sources": sorted(sources), "hls_streams": sorted(streams),
         "images": sorted(images)},
        ensure_ascii=False,
    )


def try_wayback_media(url):
    """Cookie-free media list from archived captures: the page itself AND, for
    creator/listing URLs, everything archived beneath it (a profile page
    capture rarely carries media; its archived /posts/... children do).

    Archived pages inline their original CDN asset URLs; the archive proxy
    prefix is stripped so the extension queues the real media, not archive
    copies. Memento (timetravel) adds captures from archives other than Wayback.
    Returns None when no capture holds media.
    """
    import time

    theme_noise = re.compile(r"/(theme|icons?)/|favicon|apple-touch|android-chrome|browserconfig|manifest"
                             r"|logo|^https?://((web\.)?archive\.org|timetravel\.mementoweb\.org)/", re.I)

    def page_media(snapshot):
        # Strip archive-proxy prefixes and drop theme/chrome assets: those
        # would otherwise masquerade as the site's real media.
        try:
            payload = json.loads(extract_media_urls(snapshot) or "null")
        except Exception:
            return {}
        if not isinstance(payload, dict):
            return {}
        proxy = re.compile(r"https?://web\.archive\.org/web/[\da-z_%+-]+?/(?=https?://)")
        out = {}
        for key, urls in payload.items():
            if isinstance(urls, str):
                urls = [urls]
            if not isinstance(urls, list):
                continue
            # Strip first: the theme rules also match archive.org URLs, so
            # filtering before stripping would drop every proxied asset.
            stripped = {proxy.sub("", u) for u in urls if isinstance(u, str)}
            clean = sorted({u for u in stripped if not theme_noise.search(u)})
            if clean:
                out.setdefault(key, set()).update(clean)
        return out

    snapshots = []
    seen = set()
    for mt in ("exact", "prefix"):
        for _ in range(3):  # availability-style backoff: CDX throttles shared IPs
            try:
                # Third-party archive API: cookie-free by design (the target site's
                # session must not ride to archive.org). Bare requests here, not
                # _browser_get, because the CDX API wants a params= dict and the
                # call carries no credential either way.
                probe = requests.get(
                    "https://web.archive.org/cdx/search/cdx",
                    params={"url": url, "matchType": mt, "output": "json",
                            "filter": "statuscode:200", "limit": "-3",
                            "collapse": "urlkey", "fl": "timestamp,original"},
                    timeout=20,
                )
                rows = [r for r in (probe.json() or [])
                        if isinstance(r, list) and len(r) >= 2 and r[0] != "timestamp"]
            except Exception:
                rows = []
                time.sleep(3)
                continue
            for ts, orig in rows:
                key = (orig or ts).lower()
                if key in seen:
                    continue
                seen.add(key)
                snapshots.append(f"https://web.archive.org/web/{ts}id_/{orig}")
            break
        if len(snapshots) >= 4:
            break
    if not snapshots:
        try:
            # Memento aggregator: snapshots from live, gem, archive.today...
            memo = requests.get(
                "https://timetravel.mementoweb.org/timeline/json/" + quote(url, safe=""),
                timeout=15)
            memento = memo.json()
            for block in (memento.get(api) for api in memento):
                for pair in (isinstance(block, dict) and block.get("memento") or []):
                    if isinstance(pair, list) and len(pair) >= 2 and str(pair[1]).startswith("http"):
                        snapshots.append(pair[1])
            snapshots = snapshots[:6]
        except Exception:
            pass

    merged = {}
    for snapshot in snapshots[:4]:
        for key, urls in page_media(snapshot).items():
            merged.setdefault(key, set()).update(urls)
    if not merged:
        return None
    return json.dumps({k: sorted(v) for k, v in merged.items()}, ensure_ascii=False)


# One extractor per site: each reads that site's embedded player JSON. The
# "quality" key selects the rendition (flash|hd|sd for the tube sites, high|low
# for FapHouse); OnlyFans streams are listed in its API posts payload.
def _stream_keys(node, found):
    # Blanket player-config pass: any dict key whose name hints at a rendition
    # and whose value is a playable URL (works for tube sites AND news CMSes).
    if isinstance(node, dict):
        for key, value in node.items():
            if isinstance(value, str) and re.search(r"\.(m3u8|mp4|mpd|webm)(\?|$)", value, re.I):
                quality = key.lower()
                label = ""
                if "quality" in quality or "flash" in quality:
                    label = quality.split("_")[-1]
                found[quality] = {"url": value.replace("\\/", "/"), "label": label}
            elif isinstance(value, list):
                for entry in value:
                    if isinstance(entry, dict) and isinstance(entry.get("url"), str) \
                            and re.search(r"\.(m3u8|mp4|mpd)(\?|$)", entry["url"], re.I):
                        quality = f"{key}_{entry.get('quality') or entry.get('label') or 'auto'}"
                        found[quality] = {"url": entry["url"].replace("\\/", "/"),
                                          "label": str(entry.get("quality") or "")}
                    else:
                        _stream_keys(entry, found)
            else:
                _stream_keys(value, found)
    elif isinstance(node, list):
        for entry in node:
            _stream_keys(entry, found)


def _embed_iframe(soup):
    # Blanket embed fallback: many sites (tube syndication, news, galleries)
    # put the player in an iframe whose query string carries the stream URL.
    for tag in soup.find_all("iframe", src=True):
        src = tag["src"]
        candidates = [v for _, v in parse_qsl(urlsplit(src).query)]
        candidates.append(src)
        for value in candidates:
            if re.search(r"\.(m3u8|mp4|mpd|webm)(\?|$)", value, re.I):
                return {"url": unquote(value), "label": ""}
    return None


def _json_ld_video(soup):
    # Blanket schema.org fallback: VideoObject offers are standard on tube and
    # news sites; contentUrl points straight at an mp4.
    found = {}
    for script in soup.find_all("script", type="application/ld+json"):
        try:
            data = json.loads(script.get_text())
        except (ValueError, TypeError):
            continue
        stack = [data]
        while stack:
            node = stack.pop()
            if isinstance(node, dict):
                if "VideoObject" in str(node.get("@type", "")):
                    content = node.get("contentUrl")
                    if isinstance(content, str) and re.search(
                            r"\.(mp4|m3u8|webm|mpd)(\?|$)", content, re.I):
                        found[content] = {"url": content, "label": ""}
                    for enc in node.get("embedUrl", []) if isinstance(node.get("embedUrl"), list) else []:
                        if isinstance(enc, str) and re.search(r"\.(mp4|m3u8)(\?|$)", enc, re.I):
                            found[enc] = {"url": enc, "label": ""}
                stack.extend(node.values())
            elif isinstance(node, list):
                stack.extend(node)
    return found


def _og_video(soup):
    # Blanket meta fallback: og:video / twitter:player:stream.
    found = {}
    for prop in ("og:video", "og:video:url", "og:video:secure_url",
                 "twitter:player:stream"):
        tag = (soup.find("meta", property=prop)
               or soup.find("meta", attrs={"property": prop})
               or soup.find("meta", attrs={"name": prop}))
        if tag and tag.get("content", "").startswith("http"):
            found[prop] = {"url": tag["content"], "label": ""}
    return found


def _plyr_sources(text, found):
    # Blanket JS-player fallback: unquoted-key player configs (RedTube, many
    # WP tubes) list "src":"...mp4?token=.." inline; not parseable JSON.
    for match in re.finditer(
            r'["\']?src["\']?\s*:\s*"(https?:\\?/\\?/[^"]+\.(?:mp4|m3u8|mpd)[^"]*)"', text):
        url = match.group(1).replace("\\/", "/")
        size = re.search(r'["\']?(?:quality|size)["\']?\s*:\s*"?(\d+p?)"?',
                         text[match.end():match.end() + 200])
        quality = f"quality_{size.group(1)}" if size else "src"
        found[quality] = {"url": url, "label": size.group(1) if size else ""}


def _escaped_slash_urls(text, found):
    # Blanket CDN-image pass: escaped-slash JSON strings (RedTube thumbs, many
    # tube configs) whose path ends in a media extension + transform suffix.
    for m in re.finditer(
            r'"(https?:\\?/\\?/[^"]+\.(?:mp4|m3u8|mpd)(?:\\?/[^"\\]*)?(?:\?[^"]*)?)"', text):
        url = m.group(1).replace("\\/", "/")
        if not re.search(r"\.(mp4|m3u8|mpd)([/?]|$)", url, re.I):
            continue
        found.setdefault(f"cdn_{len(found)}", {"url": url, "label": ""})


def _json_script(soup, *patterns):
    for script in soup.find_all("script", src=None):
        text = script.get_text().strip()
        if not text:
            continue
        start = text.find("{")
        end = text.rfind("}")
        if start == -1 or end <= start:
            continue
        blob = text[start:end + 1]
        if all(p in blob for p in patterns):
            try:
                return json.loads(blob)
            except ValueError:
                # Player config embedded in JS (not strict JSON, e.g. single-quoted
                # keys): regex out the stream URLs directly.
                found = {}
                _walk_streams(blob, found)
                return found or None
    return None


def _walk_streams(node, found):
    if isinstance(node, str):
        # Plyr-style sources: "sources":[{"src":"https:\/\/cdn...mp4?token=..","size":720}]
        for match in re.finditer(
                r'"src"\s*:\s*"(https?:\\?/\\?/[^"]+\.(?:mp4|m3u8|mpd)[^"]*)"', node):
            url = match.group(1).replace("\\/", "/")
            size = re.search(r'"size"\s*:\s*(\d+)', node[match.end():match.end() + 200])
            quality = f"quality_{size.group(1)}" if size else "src"
            found[quality] = {"url": url, "label": size.group(1) if size else ""}
    elif isinstance(node, dict):
        for key, value in node.items():
            if isinstance(value, str) and re.search(r"\.(m3u8|mp4|mpd)(\?|$)", value, re.I):
                label = ""
                quality = key.lower()
                if "quality" in quality or "flash" in quality:
                    label = quality.split("_")[-1]
                found[quality] = {"url": value.replace("\\/", "/"), "label": label}
            else:
                _walk_streams(value, found)
    elif isinstance(node, list):
        for entry in node:
            _walk_streams(entry, found)


def host_of(url):
    return urlsplit(url).netloc.lower().removeprefix("www.")


def _hypnotube(url, cookie_header=None):
    # MechBunny tubes embed the stream in a Plyr `sources` array with escaped
    # slashes; it is JS, not strict JSON, so regex-extract it from the page text.
    headers = dict(HEADERS)
    if cookie_header:
        headers["Cookie"] = cookie_header
    response = _browser_get(url, headers=headers, timeout=20)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    found = {}
    for script in soup.find_all("script", src=None):
        _walk_streams(script.get_text(), found)
    if not found:
        return None
    title = soup.find("meta", property="og:title")
    best = max(found.values(), key=lambda s: ("?" in s["url"], len(s["url"])))
    return json.dumps({
        "source": host_of(url),
        "title": title.get("content") if title else None,
        **best,
    }, ensure_ascii=False)


def _civitai(url, cookie_header=None):
    # Civitai's public REST API returns model metadata, sample images, and the
    # signed file URLs (safetensors/ckpt) as clean JSON — no page scraping.
    headers = dict(HEADERS)
    if cookie_header:
        headers["Cookie"] = cookie_header
    match = re.search(r"/models/(\d+)", urlsplit(url).path)
    if not match:
        return _civitai_article(url, headers)
    data = _browser_get(
        f"https://civitai.com/api/v1/models/{match.group(1)}",
        headers=headers, timeout=20).json()

    images = []
    files = []
    for version in data.get("modelVersions", []):
        for img in version.get("images", []):
            url_value = img.get("url")
            if url_value:
                images.append(url_value)
        for f in version.get("files", []):
            file_url = f.get("url")
            if file_url:
                files.append({"url": file_url, "label": f.get("name") or "model"})

    if not (images or files):
        return None
    return json.dumps({
        "source": "civitai.com",
        "title": data.get("name"),
        "hls_streams": [files[0]["url"]] if files else [],
        "video_sources": images,
    }, ensure_ascii=False)


def _civitai_article(url, headers):
    # Article pages embed their images in Next.js flight data as escaped JSON.
    response = _browser_get(url, headers=headers, timeout=20)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    title = soup.find("meta", property="og:title")
    images = []
    for match in re.finditer(r"https:\\?/\\?/image\.civitai\.com[^\"'\\\s]+",
                             response.text):
        img = match.group(0).replace("\\/", "/")
        if img not in images:
            images.append(img)
    if not images:
        return None
    return json.dumps({
        "source": "civitai.com",
        "title": title.get("content") if title else None,
        "hls_streams": [],
        "video_sources": images,
    }, ensure_ascii=False)


def _host_is(host: str, domain: str) -> bool:
    """RT-012: a substring test matched `civitai.com.evil.com`. Only the bare
    domain or a dotted subdomain counts."""
    return host == domain or host.endswith("." + domain)


def site_specific(url, cookie_header=None):
    parts = urlsplit(url)
    host = parts.netloc.lower().removeprefix("www.")
    headers = dict(HEADERS, Cookie=cookie_header) if cookie_header else HEADERS
    if _host_is(host, "civitai.com"):
        return _civitai(url, cookie_header)
    if _host_is(host, "hypnotube.com"):
        return _hypnotube(url, cookie_header)
    # Raw parser (not soup_of): site extractors need inline script text intact.
    # `headers` already carries the session cookie when one was supplied, so the
    # credential-ride path (_fetch_with_credentials) strips it on a cross-origin
    # redirect rather than leaking it to a third-party CDN.
    soup = BeautifulSoup(
        _fetch_with_credentials(url, headers, 20).text,
        "html.parser")

    found = {}
    if "faphouse.com" in host:
        data = _json_script(soup, "player", "quality")
    elif "pornhub.com" in host:
        data = _json_script(soup, "flash", "hd", "sd")
    elif "xhamster.com" in host:
        data = _json_script(soup, "quality", "url")
    elif "youporn.com" in host:
        data = _json_script(soup, "flash", "hd")
    elif "onlyfans.com" in host:
        data = _json_script(soup, "streams", "url")
    elif "redtube.com" in host:
        data = _json_script(soup, "flash", "hd")
    else:
        data = None
    if data is not None:
        _walk_streams(data, found)

    # Blanket passes: run on every site (site-specific results win; these fill gaps).
    for script in soup.find_all("script", src=None):
        text = script.get_text()
        _stream_keys(_loose_json(text), found)
        _plyr_sources(text, found)
        _escaped_slash_urls(text, found)
    found.update({k: v for k, v in _og_video(soup).items() if k not in found})
    found.update({k: v for k, v in _json_ld_video(soup).items() if k not in found})
    iframe = _embed_iframe(soup)
    if iframe and "iframe" not in found:
        found["iframe"] = iframe

    if not found:
        return None
    # Prefer the rendition with a query string (signed CDN tokens), then the longest URL.
    best = max(found.values(), key=lambda s: ("?" in s["url"], len(s["url"])))
    return json.dumps({"source": host, **best}, ensure_ascii=False)


def _loose_json(text):
    # Parse a script's leading JSON object; tolerate trailing JS by slicing to
    # the last brace. Returns None when there is no JSON-shaped blob.
    text = text.strip()
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end <= start:
        return None
    try:
        return json.loads(text[start:end + 1])
    except ValueError:
        return None


def bypass_paywall(url):
    # Per-host tactic memory: the ladder is a fixed order, but a host that
    # answers through one lane (say, AMP) will answer through the same lane for
    # its next article. Record which lane produced text for each host and, on a
    # repeat visit, run that lane first. The memory is in-process only (the host
    # spawns bypass.py fresh per URL), so it bounds repeated work inside one
    # batch — a card-crawl of fifty pages from the same site pays the dead lanes
    # once, not fifty times. It is a hint, not a gate: a lane that failed last
    # time still runs if the remembered one fails this time.
    host = host_of(url)
    order = _tactic_order(host)
    for attempt in order:
        try:
            result = attempt(url)
            if result:
                _note_tactic(host, attempt.__name__)
                return result
        except Exception:
            continue
    return None


# Lane order, weakest-to-strongest, matching the original ladder. The names are
# the module-level function objects, so __name__ is stable.
_LANE_LADDER = (
    try_amp,
    try_rss,
    try_archive_today,
    try_wayback,
    try_incognito,
    try_embedded_json,
    try_bot_ua,
)
_LANE_BY_NAME = {fn.__name__: fn for fn in _LANE_LADDER}

# host -> [lane names that have produced text for this host, most recent first]
_TACTIC_MEMORY = {}


def _tactic_order(host):
    """The ladder with this host's proven-good lanes rotated to the front."""
    remembered = list(_TACTIC_MEMORY.get(host, ()))
    if not remembered:
        return _LANE_LADDER
    front = tuple(_LANE_BY_NAME[name] for name in remembered if name in _LANE_BY_NAME)
    rest = tuple(fn for fn in _LANE_LADDER if fn.__name__ not in remembered)
    return front + rest


def _note_tactic(host, lane_name):
    """Record that `lane_name` produced text for `host`, most recent first."""
    if not host:
        return
    seen = [n for n in _TACTIC_MEMORY.get(host, ()) if n != lane_name]
    _TACTIC_MEMORY[host] = (lane_name,) + tuple(seen)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) < 2:
        print(json.dumps({"source": "cli", "text": "usage: bypass.py <url> [media|cookies]"}))
        sys.exit(1)
    mode = sys.argv[2] if len(sys.argv) > 2 else ""
    # The native host hands the session cookie over in ABLIERATED_COOKIE_HEADER
    # so it never appears in argv, where any local process listing could read
    # it. The positional form stays supported for hand-run CLI use.
    cookie_header = os.environ.get("ABLIERATED_COOKIE_HEADER") or (
        sys.argv[3] if len(sys.argv) > 3 else None
    )
    if mode == "media":
        print(site_specific(sys.argv[1], cookie_header)
              or extract_media_urls(sys.argv[1], cookie_header)
              or try_wayback_media(sys.argv[1])
              or json.dumps({"video_sources": [], "hls_streams": [], "images": []}))
        sys.exit(0)
    payload = bypass_paywall(sys.argv[1])
    if payload is None:
        sys.exit(2)
    print(payload)
