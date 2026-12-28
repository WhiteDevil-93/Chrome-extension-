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
import tempfile
import time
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


# ---------------------------------------------------------------- classification
#
# RT-018-era finding: an empty video_sources/hls_streams/images list was the
# same answer for "no media on the page", "bot-walled", "entitlement-gated" and
# "no extractor branch". Those are four different facts and the ladder could not
# tell them apart, so nothing downstream could learn from a miss.

STATUS_OK = "ok"
STATUS_NO_MEDIA = "no-media"
STATUS_BLOCKED = "blocked"
STATUS_ENTITLEMENT = "entitlement"
STATUS_NO_EXTRACTOR = "no-extractor"

_BLOCKED_MARKERS = ("just a moment", "cf-chl", "enable javascript and cookies",
                    "captcha", "unusual traffic", "access denied")
_ENTITLEMENT_MARKERS = ("hit subscribe", "subscribe to unlock", "pay-per-view",
                        "members-only", "member only", "start free trial",
                        "this video is for subscribers")

# What the last fetch saw. The lanes run in sequence, so this describes the
# request that most recently explained the miss.
_LAST = {"status": None, "bytes": 0, "blocked": False, "entitlement": False,
         "shell": False}


def _record_response(response, url):
    """Remember what the last fetch said, so a miss can be classified instead of
    returned as an empty list. Best effort: a lane that never fetched leaves the
    previous record alone rather than inventing one."""
    try:
        body = response.text or ""
    except Exception:
        body = ""
    status = getattr(response, "status_code", None)
    low = body[:200000].lower()
    _LAST["status"] = status
    _LAST["bytes"] = len(body)
    _LAST["blocked"] = bool(status in (401, 403, 429)) or any(
        marker in low for marker in _BLOCKED_MARKERS)
    _LAST["entitlement"] = any(marker in low for marker in _ENTITLEMENT_MARKERS)
    # A shell: a 200, small, and carrying no player or media shape at all. This
    # is the SPA case — the page is not free, it is unrendered.
    _LAST["shell"] = bool(status == 200 and len(body) < 20000
                          and "<video" not in low and "mediadefinitions" not in low
                          and "plyr" not in low and "jwplayer" not in low)


def classify(has_result):
    """The one place a miss becomes a word. `has_result` is whatever the ladder
    produced; the reason comes from what the last fetch saw."""
    if has_result:
        return STATUS_OK
    if _LAST["entitlement"]:
        return STATUS_ENTITLEMENT
    if _LAST["blocked"]:
        return STATUS_BLOCKED
    if _LAST["shell"]:
        # No SSR to read and no extractor branch for the host: saying "no media"
        # would be wrong, and saying "free" would be worse.
        return STATUS_NO_EXTRACTOR
    return STATUS_NO_MEDIA


def _payload(status, **extra):
    out = {"status": status}
    out.update(extra)
    return json.dumps(out, ensure_ascii=False)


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
        response = _cffi.get(url, **kwargs)
    except ImportError:
        response = requests.get(url, headers=headers or HEADERS, timeout=timeout,
                                allow_redirects=allow_redirects)
    _record_response(response, url)
    return response


def _origin_of(url):
    split = urlsplit(url)
    return f"{split.scheme}://{split.netloc}"


def _auth_headers():
    # Bearer-token sites (Cognito SPAs like AdultTime) gate media by a JWT in an
    # Authorization header, not a cookie. The extension captures the page's own
    # "Authorization: ..." header and hands it over in ABLIERATED_AUTH_HEADER
    # (env, never argv). "Name: value"; no colon, no header. It rides through
    # _fetch_with_credentials, which strips it on a cross-origin redirect.
    raw = os.environ.get("ABLIERATED_AUTH_HEADER") or ""
    at = raw.find(":")
    if at <= 0:
        return {}
    name = raw[:at].strip()
    value = raw[at + 1:].strip()
    return {name: value} if name and value else {}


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
    for script in soup.find_all("script"):
        # Inline JSON has no src attribute; selecting only script[src] hid it.
        # External tags still have empty get_text() and are skipped by json.loads.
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
    headers.update(_auth_headers())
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

    # F8/F4: every candidate here came from page-controlled markup. Drop any
    # whose origin is crafted to impersonate the page's host before the list
    # ever reaches the queue, so a hostile page cannot name the download origin.
    sources = {s for s in sources if _candidate_is_safe(url, s)}
    streams = {s for s in streams if _candidate_is_safe(url, s)}
    images = {i for i in images if _candidate_is_safe(url, i)}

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


def _media_definitions(soup, found):
    """The tube shape the barrier survey found dominant: one JSON array of
    renditions under a known key. `_stream_keys` already walks lists generically
    but demands a clean .m3u8/.mp4/.mpd suffix and only reads `url`; signed
    tokens and `src` break both. This pass takes either key and does not require
    the suffix, so one generic extractor covers more ground than the hand-written
    branches -- which then become exceptions, not the mechanism."""
    for script in soup.find_all("script", src=None):
        text = script.get_text()
        if "mediaDefinitions" not in text and "media_definitions" not in text:
            continue
        pattern = r'"media[_-]?[Dd]efinitions"\s*:\s*(\[.*?\])'
        for match in re.finditer(pattern, text, re.S):
            try:
                entries = json.loads(match.group(1))
            except ValueError:
                continue
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                for key in ("url", "src", "file"):
                    value = entry.get(key)
                    if isinstance(value, str) and value.startswith("http"):
                        label = str(entry.get("quality") or entry.get("label") or "")
                        found.setdefault(
                            "mediaDefinitions_" + (label or "auto"),
                            {"url": value.replace("\\/", "/"), "label": label})


def _media_definitions_json(node, found):
    """The same shape, for a parsed JSON body rather than a script tag."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key.lower().replace("_", "") == "mediadefinitions" and isinstance(value, list):
                for entry in value:
                    if isinstance(entry, dict):
                        for field in ("url", "src", "file"):
                            if isinstance(entry.get(field), str) and entry[field].startswith("http"):
                                found.setdefault("mediaDefinitions_auto",
                                                 {"url": entry[field], "label": ""})
            else:
                _media_definitions_json(value, found)
    elif isinstance(node, list):
        for entry in node:
            _media_definitions_json(entry, found)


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


def normalize_host(raw):
    """One normalizer for every matcher (RT-020 and the drift class behind it).

    Lowercase, no port, no userinfo, no trailing dot, no www., IDN to punycode.
    `bypass.py` lowercased and stripped www. while `_host_is` compared the bare
    netloc, so a trailing dot matched in one lane and missed in another."""
    host = (raw or "").strip().lower()
    if not host:
        return ""
    host = host.split("/")[0].split("?")[0].split("#")[0]
    if "@" in host:
        host = host.rsplit("@", 1)[1]
    if host.startswith("["):
        host = host.split("]")[0].lstrip("[")
    else:
        host = host.split(":")[0]
    host = host.rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    try:
        host = host.encode("idna").decode("ascii")
    except Exception:
        pass
    return host


def host_of(url):
    return normalize_host(urlsplit(url).netloc)


def _candidate_is_safe(page_url, candidate):
    """F8/F4 — a media candidate's origin is page-controlled markup, so a hostile
    page must not be able to steer the download to an origin crafted to be
    mistaken for the page's own host.

    The media in this tool legitimately lives on third-party CDNs (a page on one
    host, its stream on another), so this is NOT a same-origin gate — an honest
    cross-host CDN passes. It refuses only the impersonation shapes the barrier
    survey turned up, after resolving the TRUE host through `normalize_host` so
    case, a trailing dot or a port cannot disguise it:

      - a non-http(s) scheme, or an empty host (hygiene: no javascript:/data:);
      - userinfo in the authority (`trusted-host@evil-host/...`) — the classic
        `@` confusion trick, which no legitimate media URL needs;
      - an IDN/punycode (`xn--`) host that is not the page's own host — the
        homograph lookalike class (this tool's real CDNs are all ASCII);
      - the page's own host reused as a leading or buried label with a foreign
        tail (`rt4.site.app.evil.example`) — the subdomain-decoy shape. A
        genuine subdomain of the page host (`media.rt4.site.app`) is a pure
        suffix and is left alone.

    Case and a trailing dot normalize to the page's own host, so they are the
    same destination and stay allowed; only a host pointing somewhere else while
    dressed as the page is refused."""
    split = urlsplit(candidate or "")
    if split.scheme not in ("http", "https"):
        return False
    netloc = split.netloc
    if not netloc or "@" in netloc:
        return False
    cand = normalize_host(netloc)
    if not cand:
        return False
    page = normalize_host(urlsplit(page_url or "").netloc)
    if cand == page:
        return True
    if "xn--" in cand:
        return False
    if page and (
        cand.startswith(page + ".")
        or (("." + page + ".") in ("." + cand + ".")
            and not cand.endswith("." + page))
    ):
        return False
    return True


def _safe_found(page_url, found):
    """Drop every origin-confusable candidate from a {key: {"url": ...}} map."""
    return {k: v for k, v in found.items()
            if isinstance(v, dict) and _candidate_is_safe(page_url, v.get("url"))}


_QUALITY_WORDS = {
    "sd": 240,
    "flash": 360,
    "low": 360,
    "hq": 720,
    "hd": 720,
    "high": 1080,
    "original": 2160,
    "master": 10000,
}


def _quality_height(candidate):
    """Return a comparable rendition height, or -1 when none is declared.

    Player configs variously call the same field quality, size, label, or put
    the rendition in the URL. Read all of those shapes before falling back to
    the old signed-URL/length heuristic; otherwise a long 720p URL can beat a
    short 1080p one.
    """
    url = str(candidate.get("url") or "")
    label = str(candidate.get("label") or "")
    for text in (label, url):
        match = re.search(r"(\d{3,4})p(?=[._/?#]|$)", text, re.I)
        if not match:
            match = re.search(r"x(\d{3,4})(?=[._/?#]|$)", text, re.I)
        if not match:
            match = re.search(r"[._-](\d{3,4})(?=[._/?#]|$)", text, re.I)
        if match:
            value = int(match.group(1))
            if 144 <= value <= 4320:
                return value
    if re.fullmatch(r"\d{3,4}", label.strip()):
        value = int(label)
        if 144 <= value <= 4320:
            return value
    for word, height in _QUALITY_WORDS.items():
        if re.search(r"(?:^|[/_.-])" + re.escape(word) + r"(?:[/_.-]|$)",
                     label, re.I):
            return height
    if re.search(r"/(?:master|playlist|index)\.(?:m3u8|mpd)(?:[?#]|$)", url, re.I):
        return 10000
    return -1


def _best_media(found):
    # Resolution is the quality signal; signedness and URL length only break
    # ties when two candidates declare the same rendition (or neither does).
    return max(found.values(), key=lambda s: (
        _quality_height(s), "?" in s["url"], len(s["url"])))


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
    best = _best_media(found)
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
    domain or a dotted subdomain counts. Both sides go through normalize_host
    so a trailing dot, a port or an uppercase host cannot split the match."""
    h = normalize_host(host)
    d = normalize_host(domain)
    return bool(h) and bool(d) and (h == d or h.endswith("." + d))


JSON_SCRIPT_SITE_QUERIES = (
    ("faphouse.com", ("player", "quality")),
    ("pornhub.com", ("flash", "hd", "sd")),
    ("xhamster.com", ("quality", "url")),
    ("youporn.com", ("flash", "hd")),
    ("onlyfans.com", ("streams", "url")),
    ("redtube.com", ("flash", "hd")),
)


def site_specific(url, cookie_header=None):
    parts = urlsplit(url)
    host = normalize_host(parts.netloc)
    headers = dict(HEADERS)
    if cookie_header:
        headers["Cookie"] = cookie_header
    headers.update(_auth_headers())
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
    data = None
    for domain, query in JSON_SCRIPT_SITE_QUERIES:
        if _host_is(host, domain):
            data = _json_script(soup, *query)
            break
    if data is not None:
        _walk_streams(data, found)

    # Blanket passes: run on every site (site-specific results win; these fill gaps).
    for script in soup.find_all("script", src=None):
        text = script.get_text()
        _stream_keys(_loose_json(text), found)
        _media_definitions(soup, found)
        _plyr_sources(text, found)
        _escaped_slash_urls(text, found)
    found.update({k: v for k, v in _og_video(soup).items() if k not in found})
    found.update({k: v for k, v in _json_ld_video(soup).items() if k not in found})
    iframe = _embed_iframe(soup)
    if iframe and "iframe" not in found:
        found["iframe"] = iframe

    # F8/F4: the page chose these URLs; refuse any origin dressed up as the
    # page's own host before one is picked as the download target.
    found = _safe_found(url, found)
    if not found:
        return None
    # Prefer the highest declared resolution; signed URL and length break ties.
    best = _best_media(found)
    # `source` keeps the original netloc, port included: the normalized host is
    # for matching, and a loopback fixture with no port is indistinguishable
    # from the next one.
    return json.dumps({"source": parts.netloc, **best}, ensure_ascii=False)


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
    # repeat visit, run that lane first. The memory is on disk (lane-memory.json,
    # 7-day TTL) — the host spawns bypass.py fresh per URL, so anything else
    # would die between runs and a card-crawl would pay the dead lanes every
    # time. It is a hint, not a gate: a lane that failed last time still runs
    # if the remembered one fails this time.
    host = host_of(url)
    order = _tactic_order(host)
    for attempt in order:
        try:
            result = attempt(url)
        except Exception:
            _note_tactic(host, attempt.__name__, False)
            continue
        if result:
            _note_tactic(host, attempt.__name__, True)
            payload = json.loads(result)
            payload["status"] = STATUS_OK
            return json.dumps(payload, ensure_ascii=False)
        _note_tactic(host, attempt.__name__, False)
    # Nothing produced. Say why rather than returning an empty list: the four
    # kinds of miss are different facts and only one of them is "no media".
    return _payload(classify(False))


# Lane order, weakest-to-strongest, matching the original ladder. The names are
# the module-level function objects, so __name__ is stable.
# The SPA case: a 200 shell with no media is not "free", it is unrendered, and
# the page's own XHR surface is the next thing worth asking. Only hosts with a
# known public endpoint are tried, and a miss here changes nothing but the
# reason we report -- the classification already says no-extractor or entitlement
# rather than returning an empty list.
SITE_API = {
    "onlyfans.com": "/api2/v2/users/{name}/posts?limit=5&offset=0",
}


def _try_app_api(url):
    host = host_of(url)
    template = SITE_API.get(host)
    if not template:
        return None
    path_parts = urlsplit(url).path.strip("/").split("/")
    name = path_parts[0] if path_parts and path_parts[0] else ""
    if not name:
        return None
    api_url = (urlsplit(url).scheme + "://" + host + template.format(name=quote(name)))
    try:
        response = _browser_get(api_url,
                                headers={**HEADERS, "accept": "application/json"},
                                timeout=20)
    except Exception:
        return None
    if getattr(response, "status_code", None) != 200:
        return None
    try:
        entries = response.json()
    except Exception:
        return None
    found = {}
    _stream_keys(entries, found)
    _media_definitions_json(entries, found)
    # F8/F4: the API body is page-controlled too; refuse an impersonating origin.
    found = _safe_found(url, found)
    if not found:
        return None
    best = _best_media(found)
    return json.dumps({"source": host, "via": "app-api", **best}, ensure_ascii=False)


_LANE_LADDER = (
    try_amp,
    try_rss,
    try_archive_today,
    try_wayback,
    try_incognito,
    try_embedded_json,
    try_bot_ua,
    _try_app_api,
)
_LANE_BY_NAME = {fn.__name__: fn for fn in _LANE_LADDER}

# host -> {lane: {"ok": n, "fail": n, "ts": epoch}}
#
# The in-process dict this replaces died with the host, so a card-crawl of fifty
# pages paid the dead lanes once per run and then paid them again next run. The
# host spawns bypass.py fresh per URL, so the memory has to be on disk to mean
# anything across runs. A lane that keeps failing is demoted to the back, not
# deleted: it still runs when the remembered lane fails this time.
MEMORY_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir(),
                          "Ablierated")
MEMORY_PATH = os.path.join(MEMORY_DIR, "lane-memory.json")
MEMORY_TTL_SEC = 7 * 24 * 3600
MEMORY_DEMOTE_AFTER = 3

_MEMORY = None


def _memory_load():
    global _MEMORY
    if _MEMORY is not None:
        return _MEMORY
    try:
        with open(MEMORY_PATH, encoding="utf-8") as handle:
            data = json.load(handle)
        _MEMORY = data if isinstance(data, dict) else {}
    except Exception:
        _MEMORY = {}
    return _MEMORY


def _memory_save():
    try:
        os.makedirs(MEMORY_DIR, exist_ok=True)
        with open(MEMORY_PATH, "w", encoding="utf-8") as handle:
            json.dump(_MEMORY, handle)
    except Exception:
        pass


def _tactic_order(host):
    """The ladder with this host's proven-good lanes rotated to the front and
    its repeatedly-failing lanes pushed to the back."""
    now = time.time()
    per_host = _memory_load().get(host) or {}
    fresh = {}
    for lane, record in per_host.items():
        if not isinstance(record, dict):
            continue
        try:
            age = now - float(record.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        if age < MEMORY_TTL_SEC:
            fresh[lane] = record
    names = [fn.__name__ for fn in _LANE_LADDER]

    def counts(record):
        try:
            return int(record.get("ok") or 0), int(record.get("fail") or 0)
        except (TypeError, ValueError):
            return 0, 0

    good = sorted(
        (lane for lane, record in fresh.items() if counts(record)[0] > 0
         and counts(record)[1] < MEMORY_DEMOTE_AFTER),
        key=lambda lane: -float(fresh[lane].get("ts") or 0))
    bad = [lane for lane, record in fresh.items()
           if counts(record)[1] >= MEMORY_DEMOTE_AFTER]
    front = [n for n in good if n in names]
    back = [n for n in bad if n in names]
    rest = [n for n in names if n not in front and n not in back]
    ordered = tuple(_LANE_BY_NAME[n] for n in front + rest + back)
    return ordered or _LANE_LADDER


def _note_tactic(host, lane_name, ok):
    """Record an outcome for one lane on one host, durable across runs."""
    if not host:
        return
    per_host = _memory_load().setdefault(host, {})
    record = per_host.setdefault(lane_name, {"ok": 0, "fail": 0, "ts": 0})
    if not isinstance(record, dict):
        record = {"ok": 0, "fail": 0, "ts": 0}
        per_host[lane_name] = record
    if ok:
        record["ok"] = int(record.get("ok") or 0) + 1
        record["fail"] = 0
    else:
        record["fail"] = int(record.get("fail") or 0) + 1
    record["ts"] = time.time()
    _memory_save()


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
        # The chain keeps its None contract; only the top level classifies, so
        # an internal lane still falls through to the next one.
        for attempt in (lambda: site_specific(sys.argv[1], cookie_header),
                        lambda: extract_media_urls(sys.argv[1], cookie_header),
                        lambda: try_wayback_media(sys.argv[1])):
            raw = attempt()
            if raw:
                try:
                    payload = json.loads(raw)
                    payload["status"] = STATUS_OK
                    raw = json.dumps(payload, ensure_ascii=False)
                except ValueError:
                    pass
                print(raw)
                sys.exit(0)
        print(_payload(classify(False), video_sources=[], hls_streams=[], images=[]))
        sys.exit(0)
    payload = bypass_paywall(sys.argv[1])
    # bypass_paywall now always returns a classified payload, so the caller gets
    # a reason instead of an exit code and an empty stdout.
    print(payload)
    sys.exit(0)
