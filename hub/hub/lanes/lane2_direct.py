"""Lane 2 — direct HTTP fetch with Range-resume.

v1: hub fetches directly with requests. On Range reject (200 full body),
rewrites to .part2 and atomic-swaps. No chunk protocol — the extension
pushes the whole file in one request.

A mid-stream cut (the field's IncompleteRead shape) is the lane's own retry,
not the item's death: see LANE2_STREAM_ATTEMPTS below.
"""
import json
import os
import re
import sys
import time
from urllib.parse import urljoin, urlsplit

import requests

from ..disk import CHUNK_SIZE
from ..media_kinds import MEDIA_PATH_SUFFIXES, MANIFEST_EXTENSIONS, STREAM_EXTENSIONS
from ..protocol import http_error_class, names_proxy_failure

# A bare "Mozilla/5.0" is a scanner's calling card: the Aylo stack (Pornhub,
# RedTube, YouPorn, Tube8) cuts bare TLS clients at the door regardless of UA
# (surveyed 2026-12-06 — ConnectionError with every non-impersonating client).
# This is the full string the page lane's own browser presents.
BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

# Statuses an exit node earns and a home line does not.
BLOCKED_BY_EXIT = (403, 429, 503)

# RT-EXPIRED (measured 2026-12-14): http-410 was the single largest media-side
# failure in the live db — 158 rows died on it, and every one was filed as
# `hub-offline`, which is the class that means "the hub could not reach the
# origin". That label is wrong on both counts: the origin answered, and it
# answered "this signed URL is gone". A dead signed link is a different fact
# from a dead network, and the difference is what an operator acts on — one
# needs a re-mint, the other needs Tor or the hub back up. 410 goes out under
# the class that already existed for it in protocol.py and has had no producer
# until now; the worker files it as `expired`, not `failed`, and the lane
# ledger is told not to punish the lane for it.
DEAD_LINK_STATUSES = (410,)
DEAD_LINK_ERROR = "expired-url"


def _http_error(status):
    """Lane result for an HTTP status the origin actually answered.

    One helper so all three return sites (the pre-stream response, the 416
    re-GET and the stream-retry re-GET) classify one status the same way; the
    sites had already drifted once. RT-4XX: the class is read from
    protocol.http_error_class rather than guessed here, so the plain lane, the
    segment lane and the ledger cannot disagree about what a 403 means — this
    function used to answer hub-offline ("the hub could not reach the origin")
    for every 4xx including a 404 the origin answered in 40 ms.
    """
    return {"error": http_error_class(status), "code": f"http-{status}"}


# "bytes 700-999/1552" -> 1552, and a 416's "bytes */1552" names 1552 as well
# (there the star is the range, not the total). Only "bytes 0-0/*" — a total of
# star — declares nothing, and that shape is refused by name downstream.
_CONTENT_RANGE_TOTAL_RE = re.compile(r"/(\d+|\*)\s*$")

# RT-HIDDEN-PULL ("safe even if slow", operator rule 2026-12-14): the hub's own IP
# must not be exposed, and a slow byte is better than a leaked one. Two flags, read
# per item so a test can flip them without reloading the module:
#   ABL_HUB_HIDDEN_PULL=1       clearnet URLs ride the SOCKS exit too, not only
#                               .onion names.
#   ABL_HUB_DIRECT_FALLBACK=1   allow the silent direct retry when the exit blocks.
#                               Off by the moment hidden pull is on: that retry is a
#                               LEAK by construction — measured over the deployed db,
#                               699/699 items ran with proxy NULL and 6.17 GB left the
#                               house through the home line, and proxyBypassed was
#                               never once set because the branch could not fire.
# The binding worry that kept clearnet off Tor is host-specific, not universal
# (measured 2026-12-14 with a freshly minted URL in the operator's own browser: the
# mp4 on publisher-media.gff.media and the m3u8 on cdn.gff.network/p/ both answered
# 206/200 IDENTICALLY over exit 185.220.100.253 and direct 102.214.228.59, order
# swapped both ways). Aylo's ev.phncdn ip= hash is the exception that stays direct.
def _env_flag(name, default=False):
    """Tri-state env read: unset -> default, anything else -> the obvious words."""
    raw = (os.environ.get(name) or "").strip().lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "on")

# Hotlink protection is per-host and it reads Referer, not the path (measured
# 2026-12-14, media.redgifs.com, three separate clips):
#   no Referer                              -> 200
#   Referer: https://www.redgifs.com/        -> 200
#   Referer: https://gooned.app/u/EvaBragg   -> 403
# The hub dresses a server-side fetch in the Referer of the page that found the
# URL, so every RedGifs clip discovered off-site was born failing: 3 rows died
# as `hub-offline/http-403` while a bare GET of the same URL returned 200.
# These are the statuses that can mean "your Referer, not my URL".
REFERER_REJECTED_STATUSES = (400, 403, 429)
# Hosts observed to reject a foreign Referer. In-process, like a scraper's
# cookie jar: a restart relearns it, one wasted request per host.
REFERER_HOSTILE: set = set()


class HeaderEncodeError(Exception):
    """A header value the wire cannot carry.

    HTTP headers travel as latin-1 (urllib and requests both encode them so),
    so a captured value with a character outside that range dies at socket
    send — as a bare ``UnicodeEncodeError: 'latin-1' codec`` that names the
    codec but not the header. ``_browser_headers`` raises this instead,
    before the request, with the offending header named.
    """


# RT-STREAMPROXY: the plain lane named the exception CLASS and dropped the
# message, while the segment lane has kept its message for months. Measured on
# the live db 2026-12-16: `attempts` carries 5 rows classed proxy-down and every
# one of them is lane='widepipe'; lane='server-safe' holds 617 items and zero
# proxy-down, because the body-phase arm hard-codes hub-offline. So a 148 MB
# pull that died mid-stream said only `stream-broken:ConnectionResetError after
# 2 attempt(s)`, and the reset's own words — `[WinError 10054] An existing
# connection was forcibly closed by the remote host`, the exact phrase
# protocol.MIDSTREAM_RESET_HINTS looks for — never reached the row at all.
# The note stays bounded and URL-free: requests puts the pool string in str(e),
# and a signed link in the code would print the minted token in every console
# row and in every `hub tail` line.
_ERROR_NOTE_MAX = 110
_URL_IN_TEXT_RE = re.compile(r"https?://\S+")


def _error_note(exc) -> str:
    """One bounded, URL-free line from an exception, for a stored error code."""
    try:
        text = " ".join(str(exc).split())
    except Exception:                       # an exception that cannot stringify
        return ""
    # RT-NAMETIMEOUT: a URL used to be deleted outright, and for a message that
    # WAS only a URL (urllib3's ReadTimeoutError(pool, url) stringifies that way)
    # the deletion left an empty note - so the row lost the host in the same
    # breath it lost the words, and _named_error dropped to the bare class name.
    # Collapse to the host instead: the query is where the minted tokens and
    # hashes live, and dropping those was the whole reason for the strip, so they
    # still go.
    text = " ".join(_URL_IN_TEXT_RE.sub(lambda m: urlsplit(m.group(0)).netloc or "",
                                        text).split()).strip(" ,;:()-")
    if len(text) > _ERROR_NOTE_MAX:
        # Say it is a summary rather than pretending the exception stopped
        # there. ASCII dots: the worker prints these codes and a non-ASCII
        # ellipsis can raise on the console's codepage.
        return text[:_ERROR_NOTE_MAX - 3].rstrip() + "..."
    return text


def _named_error(exc) -> str:
    """`ConnectionResetError: [WinError 10054] ...`, or the bare class name when
    the exception has nothing to say. The class alone was the whole record
    before this, which made a lane-2 row unreplayable."""
    note = _error_note(exc)
    return f"{type(exc).__name__}: {note}" if note else type(exc).__name__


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

# Measured 2026-12-14: the size ceiling WAS the defect. A justthegays playlist
# page answered a media-shaped URL with 479,972 bytes of HTML and completed as
# item-1797239581856 — no extension, no media, status "complete" — while a
# 1.3 KB example.com under the same URL failed correctly. Size is not the
# signal; what the server declared is. A body the server itself calls markup
# is markup at any size; the size ceiling stays as the fallback for servers
# that lie about content-type, and image/svg+xml keeps its '<' and its pass.
MARKUP_CONTENT_TYPES = frozenset((
    "text/html", "application/xhtml+xml", "text/xml", "application/xml",
))

# RT-AUTHWALL: the class is auth-wall, not hub-internal. hub-internal means the
# hub broke; this means the host served a page under a media URL because the
# pull had no session — the operator's own advice ("retry from the page tab"),
# and the same class the segment lane already uses for a licence-key wall.
# The name the operator sees, and what lane_memory.classify_lane_error turns into
# "entitlement" — one string, so the classifier and the tests cannot drift.
NOT_A_FILE_CODE = ("not-a-file: markup body under a media URL "
                   "(session-gated host? retry from the page tab)")

# RT-NOTAFILE: one code was covering two opposite failures. The live corpus held
# 7 `auth-wall` rows whose URL was never a file at all —
# `cluster.aaaconnect.info/inc/nativelive15.html?wm=…`,
# `justthegays.tv/embed/blain-summers-and-hunter-maverik-…` (4 rows: one item and
# three retries of the same page), a namecoin-style `.onion` answered at its root,
# and the `/playlists` probe — every one of them instructed to "retry from the page
# tab" as though a cookie were the missing thing. This lane already splits page from
# stream at fetch time (`MEDIA_PATH_SUFFIXES` below), so when the bytes that land are
# markup from a URL **the lane itself called a page**, the wall is not the session:
# the scrape ran and the page named no stream. Different door, different words.
NOT_A_FILE_SCRAPE_CODE = (
    "not-a-file: the page was fetched and its markup named no stream "
    "(embed/iframe or a login-walled page - scrape it, a download will not help)")

# The lane's own page/stream split, hoisted out of fetch_item so the verdict and
# the decision cannot drift.  This is the same packaged vocabulary read by
# lib/media-kinds.js; images and GIFs deliberately are not stream inputs.
STREAM_SUFFIX_PATTERN = "|".join(re.escape(extension) for extension in STREAM_EXTENSIONS)
MANIFEST_SUFFIX_PATTERN = "|".join(re.escape(extension) for extension in MANIFEST_EXTENSIONS)


def path_is_media(url) -> bool:
    """True when the URL's PATH (not the raw URL) ends in a streamable container.

    The path, because a signed CDN URL ends in a query string — testing the raw
    URL classified every one of them as a page and streamed the whole video into
    memory as text to regex it.
    """
    return (urlsplit(url or "").path or "").lower().endswith(MEDIA_PATH_SUFFIXES)


def _markup_verdict(from_page: bool) -> dict:
    """Markup landed where media was due: blame the session or blame the URL.

    `from_page` is not a guess about the URL — it is the lane's own state: True
    while the fetched URL is still the page the scrape branch decided to scrape.
    A page that resolved to a stream URL is `False`, exactly like a media URL.
    """
    if from_page:
        return {"error": "not-a-file", "code": NOT_A_FILE_SCRAPE_CODE}
    return {"error": "auth-wall", "code": NOT_A_FILE_CODE}


def _markup_body(part_path, size, content_type):
    """True when the bytes that landed are markup, not media.

    Two shapes, one answer: the original session wall (a small body, whatever
    it claims to be) and any body the server declared as markup. Returns False
    when there is nothing to read — an absent body is not a markup verdict.
    """
    declared = (content_type or "").split(";", 1)[0].strip().lower()
    if size > SESSION_WALL_MAX_BYTES and declared not in MARKUP_CONTENT_TYPES:
        return False
    try:
        with open(part_path, "rb") as probe:
            head = probe.read(512).lstrip()
    except OSError:
        return False
    return head[:1] == b"<"


# Measured 2026-12-14: a justthegays playlist crawl queued 41 signed
# https://cdn.gff.network/p/<token> URLs — no suffix at all. looks_like_manifest()
# is URL-suffix-only, so dispatch sent every one to this lane, which wrote the
# 9 KB–130 KB playlist body as if it were the film: "complete", extensionless,
# and unopenable. The signed link then died (curl replay on the same URL now
# answers 410 "playlist link expired"), so the manifest could not be resolved
# afterwards either. Only a body sniff can see this shape, and only before the
# link expires, so the lane that has the bytes hands it to the lane that can
# segment it. One hop, guarded in the worker, so a widepipe failure is terminal.
MANIFEST_ESCALATE_MAX_BYTES = 4 * 1024 * 1024
ESCALATE_MANIFEST = "hls-manifest"
MANIFEST_ESCALATION_CODE = ("playlist body under a non-manifest URL "
                            "(segment lane owns it)")


def _manifest_kind(part_path, size, content_type):
    """Return ``hls``/``dash`` when bounded body bytes name a manifest.

    URL suffixes are only a dispatch hint.  A signed extensionless URL can
    serve either grammar, and an XML declaration can precede the MPD root, so
    inspect a bounded head rather than treating the first byte as the whole
    answer.  The boolean `_manifest_body` wrapper remains for older callers.
    """
    if size <= 0 or size > MANIFEST_ESCALATE_MAX_BYTES:
        return None
    declared = (content_type or "").split(";", 1)[0].strip().lower()
    if declared in ("application/vnd.apple.mpegurl", "application/x-mpegurl"):
        return "hls"
    if declared in ("application/dash+xml", "application/mpd"):
        return "dash"
    try:
        with open(part_path, "rb") as probe:
            head = probe.read(512).lstrip()
    except OSError:
        return None
    if head.startswith((b"#EXTM3U", b"#EXT-X-", b"#EXTINF")):
        return "hls"
    if re.search(br"<(?:[A-Za-z_][\w.-]*:)?MPD(?:\s|>)", head, re.IGNORECASE):
        return "dash"
    return None


def _manifest_body(part_path, size, content_type):
    """Boolean compatibility wrapper around `_manifest_kind`."""
    return _manifest_kind(part_path, size, content_type) is not None


def _escalate_manifest(part_path, kind="hls", stream_url=None):
    """Result the worker reads as 'hand this to the segment lane'.

    The manifest bytes are dropped: they are not the deliverable, and leaving
    a playlist body in the .part invites the segment lane's remux output to be
    compared against the wrong size.  The detected grammar travels with the
    escalation so the next lane need not guess from the URL suffix.
    `stream_url` is the minted signed URL — the segment lane must fetch THIS,
    not the original page URL (which returns HTML).
    """
    try:
        os.remove(part_path)
    except OSError:
        pass
    return {"escalate": ESCALATE_MANIFEST, "manifestKind": kind,
            "streamUrl": stream_url,
            "code": MANIFEST_ESCALATION_CODE}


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
LANE2_MAX_REDIRECTS = 6


class BodyTooLarge(Exception):
    pass


def _decode_embedded_url(value: str) -> str:
    """Decode the JSON string escapes commonly found in player config."""
    value = (value or "").strip()
    if "\\" in value:
        try:
            value = json.loads(f'"{value}"')
        except (TypeError, ValueError):
            # An HTML attribute can contain a backslash without being JSON;
            # escaped slashes are still safe to normalize on their own.
            value = value.replace("\\/", "/")
    return value.replace("&amp;", "&")


def _mint_playback_url(page_html, page_url, item=None):
    """Mint a fresh stream URL via the site's playback API (called at download start).

    justthegays.tv: POST /api/video/playback {videoId, native:false}
    gayforfans/rawforfans: POST /videos/<id>/playback {native:false}
    Uses the item's cookies (cf_clearance) so Cloudflare lets the POST through.
    Returns the signed stream URL (300s expiry) or None.
    """
    item = item or {}
    headers = _browser_headers(item, page_url)
    headers["Content-Type"] = "application/json"
    proxies = _proxies_for(item)
    # justthegays: videoId is in __data.json as a devalue string
    if 'justthegays' in page_url:
        try:
            data_url = page_url.rstrip('/') + '/__data.json'
            resp = _confined_get(data_url, headers, proxies, 20)
            if resp.status_code == 200:
                body = resp.content.decode('utf-8', 'replace')
                resp.close()
                vm = re.search(r'"(\d{10,}-[a-z0-9]+)"', body)
                if vm:
                    video_id = vm.group(1)
                    pb_url = f"{urlsplit(page_url).scheme}://{urlsplit(page_url).netloc}/api/video/playback"
                    r = requests.post(pb_url, json={"videoId": video_id, "native": False},
                        headers=headers, proxies=proxies, timeout=20)
                    if r.status_code == 200:
                        return r.json().get("src")
        except Exception:
            pass
    # gayforfans/rawforfans: playback id is in the HTML
    pm = re.search(r'/videos/([A-Za-z0-9_-]{8,})/playback', page_html)
    if pm:
        try:
            pb_url = f"{urlsplit(page_url).scheme}://{urlsplit(page_url).netloc}/videos/{pm.group(1)}/playback"
            r = requests.post(pb_url, json={"native": False},
                headers=headers, proxies=proxies, timeout=20)
            if r.status_code == 200:
                return r.json().get("src")
        except Exception:
            pass
    return None


def extract_video_url(page_html, page_url):
    """Extract a stream URL from HTML attributes or embedded JSON config."""
    # M-114: the fetch boundary caps the body before it gets here; the regex
    # sees whatever it is handed. Belt and braces for a future caller that
    # passes a whole body.
    if len(page_html) > SCRAPE_HTML_CAP_BYTES:
        page_html = page_html[:SCRAPE_HTML_CAP_BYTES]

    def first(pattern):
        for value in re.findall(pattern, page_html, re.IGNORECASE):
            decoded = _decode_embedded_url(value)
            if decoded:
                return urljoin(page_url, decoded)
        return None

    # JSON uses `"src": "..."` rather than HTML's `src="..."`; accept both
    # forms and decode `\\/` / `\\u0026` before resolving relative URLs.
    attribute = r'(?:src|data-src)'
    json_attribute = r'["\']?' + attribute + r'["\']?\s*:\s*["\']'
    html_attribute = attribute + r'\s*=\s*["\']'
    for prefix, suffixes in (
        (json_attribute, MANIFEST_SUFFIX_PATTERN),
        (html_attribute, MANIFEST_SUFFIX_PATTERN),
        (json_attribute, STREAM_SUFFIX_PATTERN),
        (html_attribute, STREAM_SUFFIX_PATTERN),
    ):
        # Keep the extension restriction in the capture, as the old expressions
        # did, so a player config's unrelated src cannot become a download.
        match = first(prefix + r'([^"\']+\.(?:' + suffixes + r')[^"\']*)["\']')
        if match:
            return match
    return None


class Lane2Direct:
    def __init__(self, disk, jobs, telemetry):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def _attach_fresh_url(self, item: dict, url: str, proxies, verdict: dict) -> dict:
        """A dead signed link is only terminal if a fresh one cannot be minted.

        RT-REMINT. Measured 2026-12-17 on the live table: 31/31 `expired` rows
        died AFTER a pull had started (median 6.5 min, tightest 4.9 — the
        signature of a ~5-minute token window closing mid-file, not of a backlog),
        and 31/31 of them carry a `pageUrl` the hub never thought to re-ask. Lane
        2 could already scrape a stream URL out of a page
        (`extract_video_url`, lane2_direct.py:320) but had no path BACK from a 410
        to a fresh token, so every one of those deaths was certain.

        Ask the page once, through the same hop that served the media — a
        Tor-routed item must not scrape direct — and hand the worker the new URL
        so the row can be re-armed with its `.part` intact. Returns the verdict
        untouched when nothing qualifies, including on any exception: this runs on
        the failure path and must never manufacture a second failure there.
        """
        if verdict.get("error") != DEAD_LINK_ERROR:
            return verdict
        page = str(item.get("pageUrl") or item.get("referer") or "").strip()
        if not page or page == url:
            return verdict
        try:
            resp = _confined_get(page, _browser_headers(item), proxies, 30)
            try:
                if resp.status_code != 200:
                    return verdict
                body = bytearray()
                for piece in resp.iter_content(64 * 1024):
                    body.extend(piece)
                    if len(body) >= SCRAPE_HTML_CAP_BYTES:
                        break
            finally:
                resp.close()
            fresh = extract_video_url(body.decode("utf-8", "replace"), page)
        except Exception:
            return verdict
        if not fresh or fresh == url:
            return verdict
        out = dict(verdict)
        out["freshUrl"] = fresh
        return out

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
        # is a page to scrape rather than a stream to fetch (the path is what
        # gets tested — see path_is_media).
        page_fetch = False      # RT-NOTAFILE: are the bytes still the page's?
        if not path_is_media(url):
            page_fetch = True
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
                    page_text = body.decode("utf-8", "replace")
                    # Playback API FIRST: the HTML contains preview.mp4
                    # thumbnails, not the full video. The playback API mints
                    # the full HLS stream URL at download start.
                    stream_url = _mint_playback_url(page_text, url, item)
                    if not stream_url:
                        stream_url = extract_video_url(page_text, url)
                    if stream_url:
                        print(f"Worker: scraped stream URL from {url[:50]}...")
                        url = stream_url
                        # The page did its job: from here the bytes are the
                        # stream's, so a markup body means a wall again.
                        page_fetch = False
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
        sent_open_range = False    # RT-RANGE0: did WE put the open Range on?
        if resume_offset > 0:
            headers["Range"] = f"bytes={resume_offset}-"
        else:
            # RT-RANGE0: 497 of 598 rows had no denominator at all (measured on
            # the live db 2026-12-16: bytesTotal set on 101), because a chunked
            # origin sends no Content-Length on a plain GET — which is why most
            # bars could only sweep (RT-UNKNOWNBAR). The size is on the wire
            # anyway: an open-ended Range makes a Range-honoring origin answer
            # 206 with `Content-Range: bytes 0-N/SIZE`, and `_declared_total`
            # already reads Content-Range ahead of Content-Length on any status.
            # This is not the size probe the hub deliberately refused: it costs
            # no extra request — it IS the request the lane was already making,
            # with one header on it. Measured against the live hosts: the gff
            # pair RT-TOTAL sampled answered 206 + Content-Range to a Range
            # request. An origin that ignores the header answers 200 exactly as
            # before, and a fresh pull writes from offset zero either way.
            headers["Range"] = "bytes=0-"
            sent_open_range = True
        proxies = _proxies_for(item)
        # RT-OFFERED: the offer is known before any hop runs, so it is stamped
        # outside the loop — a row whose wire died still names the exit that was
        # on the table. `route` keeps the hop that SERVED (and a later hop
        # overwrites it, which is the point); this keeps the hop that was
        # offered, which is the only way a 'direct' row can say what it skipped
        # and the only way a 'home' row can be told from "no exit was ever
        # configured". 'home' is route's own word for that, so there is no
        # fourth vocabulary here.
        self.jobs.db.update_item(
            item_id, offeredProxy=_route_name(proxies, False))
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
        # RT-HIDDEN-PULL: with the pull hidden, the direct hop is a disclosure, so it
        # only runs when the operator asks for it by name. Hidden pull off keeps the
        # old shape exactly (proxies is None for clearnet anyway, so nothing changed).
        attempts = _attempts_for(proxies, url)
        resp = None
        used_proxies = proxies
        attempt_headers = headers
        referer_healed = False     # RT-STAMP: did the hotlink heal drop the Referer?
        last_exc = None
        # RT-CIRCUITDROP: the post-loop verdict reads these two, so they must be
        # bound even when the attempt list never ran (an empty _attempts_for is
        # not possible today, but an unbound name is a worse failure than wrong).
        attempt_proxies, direct = None, False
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
                # RT-PROXYDOWN: name the hop that died. Same word for a dead
                # circuit and a dead origin sent the operator to the wrong door
                # seven times over on the live db. RT-CIRCUITDROP: `proxied` is
                # the gate — a mid-stream reset (10054) is only the hop's fault
                # when this hop actually rode a proxy, never on the direct run.
                return {"error": ("proxy-down" if names_proxy_failure(
                                        e, proxied=bool(attempt_proxies) and not direct)
                                    else "hub-offline"),
                        "code": _named_error(e)}
            # RT-ROUTE: stamped as soon as a hop answered, before any status
            # classification, so a row that died on a Cloudflare 403 still says
            # which exit was refused. A later hop overwrites it, which is the
            # point — the row keeps the last route that actually ran, not the
            # one that was asked for.
            self.jobs.db.update_item(
                item_id, route=_route_name(attempt_proxies, direct))
            if resp.status_code in BLOCKED_BY_EXIT and not direct:
                resp.close()
                continue
            if direct:
                self.jobs.db.update_item(item_id, proxyBypassed=1)
            break
        if resp is None:
            # Every hop failed. The exception still gets the last word on which
            # layer gave up, for the same reason as the arm above — including
            # RT-CIRCUITDROP's gate: only a hop that rode the proxy can die as
            # the proxy.
            return {"error": ("proxy-down" if last_exc is not None
                                and names_proxy_failure(
                                    last_exc,
                                    proxied=bool(attempt_proxies) and not direct)
                                else "hub-offline"),
                    "code": _named_error(last_exc) if last_exc else "no-response"}
        # 416 on a Range request: the range start is past the end of the
        # representation. Two shapes, one honest answer each (measured
        # 2026-12-14: 32 items failed http-416 because fail_item deleted the
        # .part but left the ack record, so the retry Ranged from a phantom
        # offset at a file that was already complete).
        if resp.status_code == 416 and sent_open_range and resume_offset == 0:
            # RT-RANGE0: an origin that refuses an OPEN Range with 416 would
            # otherwise be filed bad-request for a header WE added — the row
            # would blame the URL for the lane's own experiment. Ours, our
            # fault: drop it and ask plainly, once. The plain 200 usually
            # carries the Content-Length the 206 would have had anyway.
            attempt_headers.pop("Range", None)
            sent_open_range = False
            resp = _confined_get(url, attempt_headers, used_proxies, 60)
        if resp.status_code == 416 and resume_offset > 0:
            resp.close()
            part_size = part_path.stat().st_size if part_path.exists() else 0
            if part_size >= resume_offset and part_size > 0:
                # The disk holds every byte the ack claims and the server
                # confirms nothing lives past the offset: the download
                # completed before the record died. Finalize what is there.
                if _markup_body(part_path, part_size,
                                resp.headers.get("Content-Type") if resp else None):
                    return _markup_verdict(page_fetch)
                manifest_kind = _manifest_kind(
                    part_path, part_size,
                    resp.headers.get("Content-Type") if resp else None)
                if manifest_kind:
                    return _escalate_manifest(part_path, manifest_kind, url)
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
                verdict = _http_error(resp.status_code)
                resp.close()
                # RT-STAMPEARLY: a refused re-GET returned from here, above the
                # stamp below, so this row died with no record of what it asked for.
                self.jobs.db.stamp_request(
                    item_id, _final_request_headers(attempt_headers))
                return self._attach_fresh_url(item, url, used_proxies, verdict)
        elif resp.status_code >= 400:
            # A 4xx on a media URL is not always a dead URL: a foreign Referer
            # is enough for a hotlink-protecting CDN (see _referer_retry). One
            # retry without it before the row is filed.
            healed = _referer_retry(url, attempt_headers, used_proxies, resp)
            if healed is None:
                verdict = _http_error(resp.status_code)
                resp.close()
                # RT-STAMPEARLY: this arm is how a dead signed link leaves the
                # lane, and it left without a recorded request. Measured
                # 2026-12-16 on the live db, lane2 rows since RT-STAMP (v17):
                # 12 carry `request` and 41 are NULL, and EVERY one of the 41 is
                # status expired / errorClass expired-url with bytesDone 0 — the
                # dead-token rows are precisely the rows an operator re-mints and
                # replays, and they were the only ones that could not say what
                # was sent. Stamped before the return; nothing here re-reads it.
                self.jobs.db.stamp_request(
                    item_id, _final_request_headers(attempt_headers))
                return self._attach_fresh_url(item, url, used_proxies, verdict)
            resp = healed
            referer_healed = True

        # RT-STAMP: recorded once the response is final, from the header dict
        # that produced it — Range popped if the 416 path restarted the read,
        # Referer dropped if the hotlink heal won (see _final_request_headers).
        self.jobs.db.stamp_request(
            item_id,
            _final_request_headers(attempt_headers, referer_dropped=referer_healed))
        range_rejected = resp.status_code == 200 and resume_offset > 0
        # RT-TOTAL: this lane used to leave bytesTotal NULL, so every pull it ran
        # rendered "691.9 MB / 0 B" and a 0% bar (measured 2026-12-14: 658 of 710
        # rows had no total; two 680-700 MB gff movies sat at "/ 0 B" for their
        # whole life). bytesTotal was only ever a CLIENT declaration — the
        # extension knows the size for a plain link and nothing at all for a
        # freshly minted one — plus lane3's end-of-run stamp. The origin does
        # say: a 1-byte Range probe against a live gff pair returned
        # "206 + Content-Range: bytes 0-0/103518", so the size is on the wire at
        # the first response. Read it there, once, before the stream starts.
        declared_total = _declared_total(resp)
        if declared_total:
            self.jobs.db.update_item(item_id, bytesTotal=declared_total)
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
                    # RT-STREAMPROXY: bodies die mid-stream far more often than
                    # connects do, and this was the arm still blaming the hub for
                    # a hop that cut it. Same gate as the connect arm, computed
                    # from the same `used_proxies` the stream actually rode, so
                    # the two arms cannot disagree about one socket. The proxied
                    # answer drops the `stream-broken` prefix on purpose:
                    # lane_memory.BLOCKED_HINTS holds that literal and is checked
                    # before the error_class widening, so keeping it would have
                    # the ledger read a Tor circuit drop as an origin wall —
                    # "blocked" — the exact mis-charge RT-CIRCUITDROP closed one
                    # layer up. `proxy-down` is spelled out in the code rather
                    # than left to error_class, because the degraded-retry call
                    # site (app.py) classifies from the code alone.
                    hop_cut = names_proxy_failure(
                        e, proxied=bool(used_proxies) and not direct)
                    return {"error": ("proxy-down" if hop_cut else "hub-offline"),
                            "code": "{}:{} after {} attempt(s)".format(
                                "proxy-down" if hop_cut else "stream-broken",
                                _named_error(e), stream_attempt)}
                time.sleep(LANE2_STREAM_BACKOFF_S * stream_attempt)
                landed_before = landed
                resume_offset = landed
                retry_headers = dict(attempt_headers)
                if landed > 0:
                    retry_headers["Range"] = f"bytes={landed}-"
                try:
                    resp = _confined_get(url, retry_headers, used_proxies, 60)
                except Exception as e2:
                    # RT-STREAMPROXY: the resume is a fresh connect on the same
                    # hop, so it earns the same verdict as the first connect. A
                    # circuit that died between chunks used to return from here
                    # as hub-offline even when the hop itself was gone.
                    hop_cut = names_proxy_failure(
                        e2, proxied=bool(used_proxies) and not direct)
                    return {"error": ("proxy-down" if hop_cut else "hub-offline"),
                            "code": "{}:{} on re-GET".format(
                                "proxy-down" if hop_cut else "stream-broken",
                                _named_error(e2))}
                if resp.status_code == 416 and landed > 0:
                    # The range start is past the end: every byte that was
                    # going to land has landed. The stream completed; only the
                    # connection died at the last instant. Finalize.
                    resp.close()
                    break
                if resp.status_code >= 400:
                    verdict = _http_error(resp.status_code)
                    resp.close()
                    return self._attach_fresh_url(item, url, used_proxies, verdict)
                fresh_rejected = resp.status_code == 200 and landed > 0
                if fresh_rejected and not range_rejected:
                    # Switching to the full re-fetch branch restarts the
                    # progress base: .part2 is written from zero.
                    landed_before = 0
                range_rejected = fresh_rejected

        total_now = part_path.stat().st_size
        if _markup_body(part_path, total_now,
                        resp.headers.get("Content-Type") if resp else None):
            return _markup_verdict(page_fetch)
        manifest_kind = _manifest_kind(
            part_path, total_now,
            resp.headers.get("Content-Type") if resp else None)
        if manifest_kind:
            # A manifest under an extensionless URL: this lane can only deliver
            # the playlist text, which is not what the operator asked for.
            return _escalate_manifest(part_path, manifest_kind, url)
        # Record the full acked set from what actually landed
        acked_full = _acked_from_bytes(total_now)
        self.jobs.db.update_item(item_id, ackedChunks=acked_full, bytesDone=total_now)
        # Every lane reports bytes, speed, reason on failure: the readback
        # stat above is the file the lane can prove it wrote, and the rate
        # is measured against the wall this fetch actually took.
        elapsed = max(time.time() - started, 1e-6)
        return {"bytesDone": total_now, "rangeRejected": range_rejected,
                "speedBps": round(total_now / elapsed)}



def probe_url(url: str, referer=None, timeout: int = 20) -> dict:
    """One request against one URL, answered without queueing work - RT-PROBE.

    Every other read the hub offers is item-bound: `hub replay` needs a row,
    `hub tail` reads the table, and the only verb that touches a URL is `pull`,
    which creates a job, a row, a file and a name. The question that needs no
    row is the one the operator asks about a dead signed link or a new host: is
    it alive, what does it declare, and which way did it go from here.

    It goes through this lane's own machinery on purpose - `_confined_get` (the
    same hand-followed redirect chain, so the jar rule applies), `_browser_headers`
    (the UA a site expects) and `_proxies_for` (the exit the hub would have used).
    A probe from a shell would answer a different question: curl gets 403
    Cf-Mitigated here, and a CLI process that is not proxy-aware puts the home
    line on the wire and reports a privacy answer it did not earn. No open Range
    either - `bytes=0-` is this lane's fetch optimisation, not a fact about the
    URL, and a probe that changes the request changes the answer.
    """
    item = {"url": url}
    if referer:
        item["referer"] = referer
    proxies = _proxies_for(item)
    hop = _route_name(proxies, False)
    headers = _browser_headers(item)
    started = time.time()
    answer = {"url": url, "hop": hop, "proxied": bool(proxies)}
    try:
        resp = _confined_get(url, dict(headers), proxies, int(timeout))
    except (requests.RequestException, OSError) as error:
        # A dead socket, a timeout and a redirect loop are all ANSWERS about the
        # wire, named by type rather than flattened into one failure: 45 of the
        # corpus's rows are http-410 dead links, and the operator needs to tell
        # "gone" from "no route to it".
        answer["error"] = "probe-failed"
        answer["code"] = type(error).__name__
        answer["ms"] = int(round((time.time() - started) * 1000))
        return answer
    try:
        answer["status"] = int(getattr(resp, "status_code", 0) or 0)
        declared = _declared_total(resp)
        answer["bytesTotal"] = declared or None
        answer["contentType"] = (resp.headers or {}).get("Content-Type")
        answer["finalUrl"] = str(getattr(resp, "url", None) or url)
    finally:
        resp.close()
    answer["ms"] = int(round((time.time() - started) * 1000))
    return answer


def _declared_total(resp) -> int:
    """The whole-file size the origin just declared, or 0 when it declared none.

    Content-Range is authoritative and survives a resume — "bytes 700-999/1552"
    still names 1552 — so it is tried first on any status. Content-Length is the
    whole file only on a 200: on a 206 it is the length of the RANGE, and
    writing that as the total would understate a resumed pull. An origin that
    rejected the Range answers 200 with the full body, so its Content-Length is
    correct too. A chunked 200 with no Content-Length declares nothing, and 0
    keeps the row honest ("unknown") instead of inventing a denominator."""
    if resp is None:
        return 0
    match = _CONTENT_RANGE_TOTAL_RE.search(resp.headers.get("Content-Range") or "")
    if match and match.group(1) != "*":
        total = int(match.group(1))
        if total > 0:
            return total
    if resp.status_code == 200:
        try:
            total = int(resp.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            return 0
        return total if total > 0 else 0
    return 0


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


def _cookie_scope_matches(record, url, now=None):
    """Whether one scoped browser cookie belongs on this request."""
    try:
        split = urlsplit(url or "")
        host = (split.hostname or "").lower().rstrip(".")
        raw_domain = str(record.get("domain") or "").lower()
        domain = raw_domain.lstrip(".").rstrip(".")
        if not host or not domain:
            return False
        host_only = record.get("hostOnly")
        if host_only is None:
            host_only = not raw_domain.startswith(".")
        if host_only:
            if host != domain:
                return False
        elif host != domain and not host.endswith("." + domain):
            return False
        request_path = split.path or "/"
        cookie_path = str(record.get("path") or "/")
        if not request_path.startswith(cookie_path):
            return False
        if (not cookie_path.endswith("/") and len(request_path) > len(cookie_path)
                and request_path[len(cookie_path)] != "/"):
            return False
        if record.get("secure") and split.scheme.lower() != "https":
            return False
        expires = record.get("expirationDate", record.get("expires"))
        if expires is not None and float(expires) <= (time.time() if now is None else now):
            return False
        return True
    except (TypeError, ValueError, OSError):
        return False


def _cookie_header(item, url=None):
    """Cookie header from the item's legacy map or origin-scoped records."""
    records = item.get("cookieRecords")
    if isinstance(records, list) and records:
        target = url or item.get("url") or ""
        matching = [record for record in records
                    if record.get("name") and _cookie_scope_matches(record, target)]
        pairs = []
        seen = set()
        for record in matching:
            key = (record.get("name"), record.get("value", ""),
                   record.get("domain"), record.get("path"),
                   json.dumps(record.get("partitionKey"), sort_keys=True))
            if key in seen:
                continue
            seen.add(key)
            pairs.append(f"{record.get('name')}={record.get('value', '')}")
            if len(pairs) >= 40:
                break
        return "; ".join(pairs) or None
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
    chain, so without this a 302 to any host received the session too.

    Exhaustion is an error, not a successful empty body.  The response is
    closed before raising so a loop cannot leak a socket or be saved as media.
    """
    original = _origin_of(url)
    current = url
    resp = None
    for hop in range(LANE2_MAX_REDIRECTS + 1):
        hop_headers = dict(headers)
        if _origin_of(current) != original:
            hop_headers = {
                k: v for k, v in hop_headers.items()
                if k.lower() not in ("cookie", "authorization", "x-api-key", "referer")
            }
        try:
            resp = requests.get(current, headers=hop_headers, stream=True, timeout=timeout,
                                proxies=proxies, allow_redirects=False)
        except requests.exceptions.ConnectionError as connection_error:
            # The TLS/UA gate speaks first with a dead socket, not a 403 (the
            # Aylo stack does exactly this). Impersonate the handshake instead
            # of failing the item at the door; no curl_cffi -> propagate the
            # original ConnectionError, not a ModuleNotFoundError.
            try:
                resp = _impersonating_get(current, hop_headers, proxies, timeout)
            except ModuleNotFoundError:
                raise connection_error
            if resp is None:
                raise
        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("Location")
            resp.close()
            if not location:
                raise requests.RequestException(
                    f"HTTP {resp.status_code} redirect had no Location: {current}")
            if hop >= LANE2_MAX_REDIRECTS:
                raise requests.TooManyRedirects(
                    f"redirect limit ({LANE2_MAX_REDIRECTS}) exceeded at {current}")
            current = urljoin(current, location)
            continue
        if resp.status_code not in (200, 206):
            # A non-2xx on a media URL deserves a named reason in the log —
            # path only, the query carries tokens and hashes.
            split = urlsplit(current)
            print(f"lane2: {resp.status_code} from {split.netloc}{split.path[:80]}",
                  file=sys.stderr)
        if 300 <= resp.status_code < 400:
            status = resp.status_code
            resp.close()
            raise requests.RequestException(f"unfollowed HTTP {status}: {current}")
        break
    return resp


def _browser_headers(item, url=None):
    """Dress a server-side fetch as the browser that found the URL.

    `url` is the URL about to be fetched, which is not always ``item["url"]`` —
    lane 2 scrapes a page first and may have swapped in a stream URL. It decides
    only whether a host that already refused a foreign Referer (REFERER_HOSTILE)
    should be asked again.
    """
    headers = {"User-Agent": BROWSER_UA}
    referer = item.get("referer")
    host = (urlsplit(url or item.get("url") or "").netloc or "").lower()
    if referer and host not in REFERER_HOSTILE:
        headers["Referer"] = referer
    cookie = _cookie_header(item, url or item.get("url"))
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


def _final_request_headers(headers, *, referer_dropped=False):
    """The dict to record as this item's request: the one that produced the FINAL
    response, never the one the lane started with (RT-STAMP / RT-STAMPEARLY).

    Range is gone when the 416 path restarted the read without it, Referer is
    gone when the hotlink heal won. A copy is returned rather than the caller's
    dict rebound, because line 482's stream-retry copies that dict: silently
    unsetting the refused Referer there would be a behaviour change dressed up
    as a record.
    """
    source = headers or {}
    if not referer_dropped:
        return dict(source)
    return {k: v for k, v in source.items() if k.lower() != "referer"}


def _referer_retry(url, headers, proxies, resp, get=None):
    """One retry with the Referer dropped, on a 4xx that may be hotlink
    protection rather than a dead URL.

    Called only after a failure, so it can never regress a request that already
    worked, and never runs twice for the same attempt. A .onion name is skipped:
    hotlink protection is a CDN feature and the .onion failure mode that matters
    here (DNS, dead service, circuit) is not Referer-shaped. On success the host
    joins REFERER_HOSTILE so the next clip to that host never sends the Referer
    at all. Returns the replacement response (the caller owns it, the original
    is closed here) or None when no retry applies or the retry also failed.
    """
    status = getattr(resp, "status_code", None)
    referer_sent = any(k.lower() == "referer" for k in headers)
    host = (urlsplit(url).netloc or "").lower()
    if (status not in REFERER_REJECTED_STATUSES or not referer_sent
            or ".onion" in host):
        return None
    thinner = {k: v for k, v in headers.items() if k.lower() != "referer"}
    try:
        fresh = (get or _confined_get)(url, thinner, proxies, 60)
    except Exception:  # noqa: BLE001 - the original failure stands
        return None
    if fresh.status_code < 400:
        REFERER_HOSTILE.add(host)
        split = urlsplit(url)
        print(f"lane2: {status} with the page Referer, {fresh.status_code} "
              f"without it — {host}{split.path[:60]} (Referer dropped for "
              f"this host)")
        resp.close()
        return fresh
    fresh.close()
    return None


def _attempts_for(proxies, url, hidden_pull=None, allow_direct=None):
    """Hop plan for one item: the exit first, the home line only when allowed.

    Each entry is (proxies_dict_or_None, is_direct). Onion never gets a direct
    hop — a bare resolver cannot name a .onion host and its DNSError used to mask
    the real proxy failure. With hidden pull on, the direct hop defaults off: it
    is a disclosure, not a retry (RT-HIDDEN-PULL)."""
    is_onion = ".onion" in (urlsplit(url or "").netloc or "").lower()
    if hidden_pull is None:
        hidden_pull = _env_flag("ABL_HUB_HIDDEN_PULL")
    if allow_direct is None:
        allow_direct = _env_flag("ABL_HUB_DIRECT_FALLBACK", default=not hidden_pull)
    return [(proxies, False)] + (
        [(None, True)] if (proxies and not is_onion and allow_direct) else [])


def _route_name(proxies, direct):
    """One word for the hop that served the request (RT-ROUTE).

    Three answers, no fourth: the proxy URL when the exit served it, 'direct'
    when an exit was offered and this hop skipped it (the row also carries
    proxyBypassed=1), and 'home' when nothing was ever offered — which is not
    the same fact as a bypass. The proxy URL is kept verbatim because two
    exits on the same machine are distinguishable only by port, and "did this
    file leave the house?" is the question the hidden-pull rule exists to
    answer."""
    if direct:
        return "direct"
    if not proxies:
        return "home"
    return str(proxies.get("https") or proxies.get("http") or "proxy")


def _proxies_for(item):
    """socks5 proxy dict for an item.

    The item's own exit always wins. The hub-wide env fallback exists for
    .onion names, and for clearnet too once ABL_HUB_HIDDEN_PULL is on. Without
    that flag a clearnet URL rides Tor only if the sender said so, because an
    exit can lose two ways: exit nodes earn 403/429/503 everywhere, and CDNs
    that bind the stream URL to the fetcher's IP reject a foreign exit outright
    (Aylo's ev.phncdn hash covers ip= — a Tor exit got a 404, verified
    2026-12-06). The binding is per-host, not a law: the gff hosts that carry
    this library answered identically from exit and home line (2026-12-14),
    which is what makes hidden_pull affordable here. The extension tags onion
    items at enqueue; this is the floor for clients that do not."""
    raw = (item.get("proxy") or "").strip()
    if raw.lower() == "direct":
        return None
    if not raw:
        netloc = urlsplit(item.get("url") or "").netloc.lower()
        is_onion = netloc.endswith(".onion") or ".onion" in netloc
        if not is_onion and not _env_flag("ABL_HUB_HIDDEN_PULL"):
            return None
        raw = (os.environ.get("ABL_HUB_SOCKS_PROXY") or "").strip()
    if not raw:
        return None
    url = raw if raw.startswith(("socks5://", "socks5h://")) else f"socks5h://{raw}"
    return {"http": url, "https": url}
