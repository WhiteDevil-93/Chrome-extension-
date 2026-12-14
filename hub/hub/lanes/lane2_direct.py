"""Lane 2 — direct HTTP fetch with Range-resume.

v1: hub fetches directly with requests. On Range reject (200 full body),
rewrites to .part2 and atomic-swaps. No chunk protocol — the extension
pushes the whole file in one request.

A mid-stream cut (the field's IncompleteRead shape) is the lane's own retry,
not the item's death: see LANE2_STREAM_ATTEMPTS below.
"""
import os
import re
import sys
import time
from urllib.parse import urljoin, urlsplit

import requests

from ..disk import CHUNK_SIZE

# A bare "Mozilla/5.0" is a scanner's calling card: the Aylo stack (Pornhub,
# RedTube, YouPorn, Tube8) cuts bare TLS clients at the door regardless of UA
# (surveyed 2026-12-06 — ConnectionError with every non-impersonating client).
# This is the full string the page lane's own browser presents.
BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

# Statuses an exit node earns and a home line does not.
BLOCKED_BY_EXIT = (403, 429, 503)


class HeaderEncodeError(Exception):
    """A header value the wire cannot carry.

    HTTP headers travel as latin-1 (urllib and requests both encode them so),
    so a captured value with a character outside that range dies at socket
    send — as a bare ``UnicodeEncodeError: 'latin-1' codec`` that names the
    codec but not the header. ``_browser_headers`` raises this instead,
    before the request, with the offending header named.
    """


# M-17/M-114: ceilings for what the wire can hand the worker. The scrape is a
# regex over text — it reads the first two megabytes, not the whole body — and
# a media stream past the cap is refused instead of filling the disk.
LANE2_MAX_BODY_BYTES = 8 * 1024 * 1024 * 1024
SCRAPE_HTML_CAP_BYTES = 2 * 1024 * 1024

# A session-gated onion player answers an anonymous fetch with a small markup
# body ("Access error") under a media URL. Completing that as a file shows the
# operator a 44-byte "video" that plays nowhere, so a tiny body that opens
# with '<' fails the item instead — loudly, with the reason named.
SESSION_WALL_MAX_BYTES = 16 * 1024

# The 2026-12-06 hub log is the evidence: a 305 MB ahcdn body died at 48 MB
# with IncompleteRead, the exception escaped fetch_item, the worker failed the
# item, and fail_item deleted the .part — so nothing could resume and a manual
# retry restarted the whole file (whose token URL had often expired by then).
# The lane now owns the mid-stream retry: record what landed, re-GET with
# Range from that offset, and fail by name only when the attempts run out or
# a retry gains no bytes. The attempt ceiling bounds the sleep: backoff is
# LANE2_STREAM_BACKOFF_S * attempt number, so three attempts cost 1s + 2s.
LANE2_STREAM_ATTEMPTS = 3
LANE2_STREAM_BACKOFF_S = 1.0


class BodyTooLarge(Exception):
    pass


def extract_video_url(page_html, page_url):
    """Extract video stream URL from page HTML."""
    # M-114: the fetch boundary caps the body before it gets here; the regex
    # sees whatever it is handed. Belt and braces for a future caller that
    # passes a whole body.
    if len(page_html) > SCRAPE_HTML_CAP_BYTES:
        page_html = page_html[:SCRAPE_HTML_CAP_BYTES]
    # Look for stream manifests (mirrors lib/media-kinds.js KIND_CONTAINERS.video)
    m3u8_matches = re.findall(r'src=["\']([^"\']+\.(?:m3u8|ism|mss|m4s|mpd)[^"\']*)["\']', page_html, re.IGNORECASE)
    if m3u8_matches:
        return urljoin(page_url, m3u8_matches[0])

    # Look for mp4/webm sources
    video_matches = re.findall(r'src=["\']([^"\']+\.(?:mp4|webm|m4v|mkv|avi|flv|wmv|m2ts|mts)[^"\']*)["\']', page_html, re.IGNORECASE)
    if video_matches:
        return urljoin(page_url, video_matches[0])

    # Look for data-src attributes
    data_src_matches = re.findall(r'data-src=["\']([^"\']+\.(?:mp4|webm|m3u8|avi|flv|wmv|m4v)[^"\']*)["\']', page_html, re.IGNORECASE)
    if data_src_matches:
        return urljoin(page_url, data_src_matches[0])

    return None


class Lane2Direct:
    def __init__(self, disk, jobs, telemetry):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def fetch_item(self, item, on_progress=None):
        """Direct fetch with Range-resume. Returns a result dict."""
        item_id = item["itemId"]
        final_name = item["finalName"]
        url = item["url"]
        started = time.time()
        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(final_name, subdir)
        part_path.parent.mkdir(parents=True, exist_ok=True)

        # If URL looks like a video page, scrape it for the actual stream URL.
        # Mirrors lib/media-kinds.js KIND_CONTAINERS: outside this set the url
        # is a page to scrape rather than a stream to fetch.
        # The path, not the whole URL: a signed CDN URL ends in a query string
        # (?X-Amz-Signature=…, ?exp=…), and testing the raw URL classified every
        # one of them as a page — which then streamed the whole video into memory
        # as text and regexed it.
        if not urlsplit(url).path.lower().endswith((
            '.mp4', '.webm', '.m3u8', '.mkv', '.mov', '.m4v', '.avi', '.flv',
            '.wmv', '.m2ts', '.mts', '.ts', '.mpd', '.mp3', '.m4a', '.wav', '.flac'
        )):
            # The scrape is a request too: a Tor-routed item that scrapes direct
            # leaks the home address for that hop.
            try:
                resp = _confined_get(
                    url, _browser_headers(item), _proxies_for(item), 30)
                if resp.status_code == 200:
                    # M-114: the regexes run over the first cap bytes, and the
                    # response is closed either way.
                    body = bytearray()
                    for piece in resp.iter_content(64 * 1024):
                        body.extend(piece)
                        if len(body) >= SCRAPE_HTML_CAP_BYTES:
                            break
                    resp.close()
                    stream_url = extract_video_url(body.decode("utf-8", "replace"), url)
                    if stream_url:
                        print(f"Worker: scraped stream URL from {url[:50]}...")
                        url = stream_url
                else:
                    resp.close()
            except Exception as e:
                print(f"Worker: page scrape failed for {url[:50]}...: {e}")

        # Resume from last acknowledged chunk
        item_fresh = self.jobs.get_item(item_id) or item
        acked = item_fresh.get("ackedChunks") or []
        resume_offset = _contiguous_bytes(acked)

        try:
            headers = _browser_headers(item)
        except HeaderEncodeError as error:
            # Audit 2.4: a captured header the wire cannot carry is the item's
            # defect, named before the first request — not a codec error at
            # socket send, and not "hub-offline" from the proxy loop below.
            return {"error": "engine-failed", "code": str(error)}
        if resume_offset > 0:
            headers["Range"] = f"bytes={resume_offset}-"
        proxies = _proxies_for(item)
        # A Cloudflare 403 is the exit's problem, not the URL's (measured: the
        # same page answers 200 from a home line). One retry without the proxy,
        # recorded so the batch can say which files left the exit. A dead exit
        # is the same shape: the connection error used to fail the item
        # outright, so a SOCKS refusal never gave the home line its turn.
        # Onion is the exception: there is no home line for a .onion name —
        # the direct hop can only DNSError, and its error used to MASK the
        # real proxy failure (measured 2026-12-14: bridge-enqueued onion items
        # recorded DNSError from the fallback while the Tor attempt was the
        # one that timed out).
        is_onion = ".onion" in (urlsplit(url).netloc or "").lower()
        attempts = [(proxies, False)] + ([(None, True)] if (proxies and not is_onion) else [])
        resp = None
        used_proxies = proxies
        attempt_headers = headers
        last_exc = None
        for attempt_proxies, direct in attempts:
            if direct:
                # M-31: the direct hop is not the exit the session was captured
                # for. The jar rides only through the proxy; the classified
                # retry carries no session credential.
                attempt_headers = {
                    k: v for k, v in headers.items()
                    if k.lower() not in ("cookie", "authorization", "x-api-key")
                }
            try:
                resp = _confined_get(url, attempt_headers, attempt_proxies, 60)
                used_proxies = attempt_proxies
            except Exception as e:
                last_exc = e
                if proxies and not direct and not is_onion:
                    # The exit never answered: the direct hop below gets its turn.
                    continue
                return {"error": "hub-offline", "code": type(e).__name__}
            if resp.status_code in BLOCKED_BY_EXIT and not direct:
                resp.close()
                continue
            if direct:
                self.jobs.db.update_item(item_id, proxyBypassed=1)
            break
        if resp is None:
            return {"error": "hub-offline",
                    "code": type(last_exc).__name__ if last_exc else "no-response"}
        # 416 on a Range request: the range start is past the end of the
        # representation. Two shapes, one honest answer each (measured
        # 2026-12-14: 32 items failed http-416 because fail_item deleted the
        # .part but left the ack record, so the retry Ranged from a phantom
        # offset at a file that was already complete).
        if resp.status_code == 416 and resume_offset > 0:
            resp.close()
            part_size = part_path.stat().st_size if part_path.exists() else 0
            if part_size >= resume_offset and part_size > 0:
                # The disk holds every byte the ack claims and the server
                # confirms nothing lives past the offset: the download
                # completed before the record died. Finalize what is there.
                if part_size <= SESSION_WALL_MAX_BYTES:
                    with open(part_path, "rb") as probe:
                        head = probe.read(512).lstrip()
                    if head[:1] == b"<":
                        return {"error": "hub-internal",
                                "code": "not-a-file: markup body under a media URL "
                                        "(session-gated host? retry from the page tab)"}
                acked_full = _acked_from_bytes(part_size)
                self.jobs.db.update_item(item_id, ackedChunks=acked_full, bytesDone=part_size)
                elapsed = max(time.time() - started, 1e-6)
                return {"bytesDone": part_size, "rangeRejected": False,
                        "speedBps": round(part_size / elapsed)}
            # Stale ack record (the .part was deleted under it). Reset and
            # fetch fresh — never Range from a phantom offset again.
            resume_offset = 0
            attempt_headers.pop("Range", None)
            resp = _confined_get(url, attempt_headers, used_proxies, 60)
            if resp.status_code >= 400:
                code = f"http-{resp.status_code}"
                resp.close()
                return {"error": "hub-offline", "code": code}
        elif resp.status_code >= 400:
            code = f"http-{resp.status_code}"
            resp.close()
            return {"error": "hub-offline", "code": code}

        range_rejected = resp.status_code == 200 and resume_offset > 0
        part2 = part_path.with_suffix(part_path.suffix + "2")
        landed_before = resume_offset

        for stream_attempt in range(1, LANE2_STREAM_ATTEMPTS + 1):
            try:
                if range_rejected:
                    # Origin rejected Range — full re-fetch to .part2, atomic swap
                    with open(part2, "wb") as f:
                        for chunk in resp.iter_content(CHUNK_SIZE):
                            if chunk:
                                f.write(chunk)
                                if f.tell() > LANE2_MAX_BODY_BYTES:
                                    raise BodyTooLarge()
                                if on_progress:
                                    on_progress(item_id, f.tell())
                    resp.close()
                    self.disk.atomic_swap_part2(final_name, part2, subdir)
                else:
                    with open(part_path, "ab" if resume_offset > 0 else "wb") as f:
                        for chunk in resp.iter_content(CHUNK_SIZE):
                            if chunk:
                                f.write(chunk)
                                if f.tell() > LANE2_MAX_BODY_BYTES:
                                    raise BodyTooLarge()
                                if on_progress:
                                    on_progress(item_id, f.tell())
                    resp.close()
                break
            except BodyTooLarge:
                resp.close()
                part2.unlink(missing_ok=True)
                return {"error": "hub-offline", "code": "body-too-large"}
            except requests.exceptions.RequestException as e:
                # A mid-stream cut, a read timeout, or a broken connection:
                # whatever the .part holds is real, and the next attempt
                # resumes from it with a Range header.
                try:
                    resp.close()
                except Exception:
                    pass
                landed = part_path.stat().st_size if part_path.exists() else 0
                if range_rejected:
                    # The .part2 re-fetch is wreckage; the resumable record
                    # stays what the .part held.
                    part2.unlink(missing_ok=True)
                else:
                    self.jobs.db.update_item(
                        item_id, ackedChunks=_acked_from_bytes(landed), bytesDone=landed)
                no_progress = landed <= landed_before
                if stream_attempt >= LANE2_STREAM_ATTEMPTS or (no_progress and landed_before > 0):
                    return {"error": "hub-offline",
                            "code": f"stream-broken:{type(e).__name__} after {stream_attempt} attempt(s)"}
                time.sleep(LANE2_STREAM_BACKOFF_S * stream_attempt)
                landed_before = landed
                resume_offset = landed
                retry_headers = dict(attempt_headers)
                if landed > 0:
                    retry_headers["Range"] = f"bytes={landed}-"
                try:
                    resp = _confined_get(url, retry_headers, used_proxies, 60)
                except Exception as e2:
                    return {"error": "hub-offline",
                            "code": f"stream-broken:{type(e2).__name__} on re-GET"}
                if resp.status_code == 416 and landed > 0:
                    # The range start is past the end: every byte that was
                    # going to land has landed. The stream completed; only the
                    # connection died at the last instant. Finalize.
                    resp.close()
                    break
                if resp.status_code >= 400:
                    resp.close()
                    return {"error": "hub-offline", "code": f"http-{resp.status_code}"}
                fresh_rejected = resp.status_code == 200 and landed > 0
                if fresh_rejected and not range_rejected:
                    # Switching to the full re-fetch branch restarts the
                    # progress base: .part2 is written from zero.
                    landed_before = 0
                range_rejected = fresh_rejected

        total_now = part_path.stat().st_size
        if total_now <= SESSION_WALL_MAX_BYTES:
            with open(part_path, "rb") as probe:
                head = probe.read(512).lstrip()
            if head[:1] == b"<":
                return {"error": "hub-internal",
                        "code": "not-a-file: markup body under a media URL "
                                "(session-gated host? retry from the page tab)"}
        # Record the full acked set from what actually landed
        acked_full = _acked_from_bytes(total_now)
        self.jobs.db.update_item(item_id, ackedChunks=acked_full, bytesDone=total_now)
        # Every lane reports bytes, speed, reason on failure: the readback
        # stat above is the file the lane can prove it wrote, and the rate
        # is measured against the wall this fetch actually took.
        elapsed = max(time.time() - started, 1e-6)
        return {"bytesDone": total_now, "rangeRejected": range_rejected,
                "speedBps": round(total_now / elapsed)}


def _contiguous_bytes(acked):
    """Compute contiguous bytes from acknowledged chunks."""
    if not acked:
        return 0
    acked_sorted = sorted(acked, key=lambda c: c["index"])
    total = 0
    expected_index = 0
    for chunk in acked_sorted:
        if chunk["index"] != expected_index:
            break
        total += chunk["byteLength"]
        expected_index += 1
    return total


def _acked_from_bytes(total):
    """The chunk table a fully-written .part of `total` bytes holds."""
    return [
        {"index": i, "byteLength": min(CHUNK_SIZE, total - i * CHUNK_SIZE)}
        for i in range((total + CHUNK_SIZE - 1) // CHUNK_SIZE)
    ]


def _cookie_header(item):
    """Sizeable Cookie header from the item's own jar, or None.

    CloudFront-signed CDNs (sex.com) answer the master and then 403 every variant
    with "Missing Key-Pair-Id" unless the signed cookies ride along.
    """
    jar = item.get("cookies") or {}
    if not isinstance(jar, dict) or not jar:
        return None
    pairs = [f"{name}={value}" for name, value in list(jar.items())[:40] if name]
    return "; ".join(pairs) or None


def _origin_of(url: str) -> str:
    split = urlsplit(url)
    return f"{split.scheme}://{split.netloc}"


def _impersonating_get(url: str, headers: dict, proxies, timeout: int):
    """curl_cffi lane for hosts that cut bare TLS clients. Optional dependency:
    without it the ConnectionError propagates and the item fails by name, which
    is still better than a silent 403. Same manual-redirect contract as the
    requests lane (allow_redirects=False), same header dict, same proxy dict —
    libcurl speaks socks5h:// natively."""
    from curl_cffi import requests as _cffi
    return _cffi.get(url, impersonate="chrome", headers=headers, timeout=timeout,
                     proxies=proxies, allow_redirects=False)


def _confined_get(url: str, headers: dict, proxies, timeout: int):
    """Follow redirects by hand so the item's jar and Referer ride only while
    the origin holds (M-35). requests keeps explicit headers across a redirect
    chain, so without this a 302 to any host received the session too."""
    original = _origin_of(url)
    current = url
    resp = None
    for _ in range(6):
        hop_headers = dict(headers)
        if _origin_of(current) != original:
            hop_headers = {
                k: v for k, v in hop_headers.items()
                if k.lower() not in ("cookie", "authorization", "x-api-key", "referer")
            }
        try:
            resp = requests.get(current, headers=hop_headers, stream=True, timeout=timeout,
                                proxies=proxies, allow_redirects=False)
        except requests.exceptions.ConnectionError:
            # The TLS/UA gate speaks first with a dead socket, not a 403 (the
            # Aylo stack does exactly this). Impersonate the handshake instead
            # of failing the item at the door; no curl_cffi -> propagate.
            resp = _impersonating_get(current, hop_headers, proxies, timeout)
            if resp is None:
                raise
        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("Location")
            resp.close()
            if not location:
                break
            current = urljoin(current, location)
            continue
        if resp.status_code not in (200, 206):
            # A non-2xx on a media URL deserves a named reason in the log —
            # path only, the query carries tokens and hashes.
            split = urlsplit(current)
            print(f"lane2: {resp.status_code} from {split.netloc}{split.path[:80]}",
                  file=sys.stderr)
        break
    return resp


def _browser_headers(item):
    """Dress a server-side fetch as the browser that found the URL."""
    headers = {"User-Agent": BROWSER_UA}
    referer = item.get("referer")
    if referer:
        headers["Referer"] = referer
    cookie = _cookie_header(item)
    if cookie:
        headers["Cookie"] = cookie
    # M-116: item-supplied headers ride last and win, case-insensitively —
    # a client that sent them believes they travel.
    for name, value in (item.get("headers") or {}).items():
        name = str(name)
        for existing in [key for key in headers if key.lower() == name.lower()]:
            del headers[existing]
        headers[name] = str(value)
    # Audit 2.4: every value has to survive the wire's latin-1 encoding. The
    # check runs here, at the one place headers are assembled for both lanes,
    # so the failure names the header instead of surfacing as a codec error
    # (or, on lane 2's proxy loop, as "hub-offline") at socket send.
    for name, value in headers.items():
        try:
            value.encode("latin-1")
        except UnicodeEncodeError:
            raise HeaderEncodeError(
                f'header "{name}" carries a value outside latin-1; '
                "the wire encodes headers as latin-1") from None
    return headers


def _proxies_for(item):
    """socks5 proxy dict for an item.

    The item's own exit always wins. The hub-wide env fallback exists for
    .onion names ONLY: a clearnet URL that rides Tor dies two ways — exit
    nodes earn 403/429/503 everywhere, and CDNs that bind the stream URL to
    the scraper's IP reject a Tor exit outright (Aylo's ev.phncdn hash
    covers ip= — a Tor exit gets a 404; verified 2026-12-06 with the hub
    itself). The extension tags onion items at enqueue; this is the floor
    for clients that do not."""
    raw = (item.get("proxy") or "").strip()
    if not raw:
        netloc = urlsplit(item.get("url") or "").netloc
        if not netloc.lower().endswith(".onion") and ".onion" not in netloc.lower():
            return None
        raw = (os.environ.get("ABL_HUB_SOCKS_PROXY") or "").strip()
    if not raw:
        return None
    url = raw if raw.startswith(("socks5://", "socks5h://")) else f"socks5h://{raw}"
    return {"http": url, "https": url}
