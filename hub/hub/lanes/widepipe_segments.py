"""Manifest -> segments for the widepipe lane.

The hub can now fetch the encrypted media itself instead of requiring the
extension to pre-save it. The parser is pure (DASH SegmentList/SegmentTemplate
and HLS media/master playlists); the downloader adds redirects, retries,
expiry refresh, and a temp directory that is removed on failure.

A 403 means the signed URL expired: re-fetch the item's page and let the
normal page scrape hand back a fresh manifest URL. If that also fails the
error is `signing-expired`, never an endless retry.
"""

from __future__ import annotations

import re
import shutil
import time
import xml.etree.ElementTree as ET
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import requests

from ..disk import SEGMENT_DIR_SUFFIX
from ..protocol import ErrorClass, http_error_class, names_proxy_failure
from .lane2_direct import (
    DEAD_LINK_STATUSES,
    HeaderEncodeError,
    _CONTENT_RANGE_TOTAL_RE,
    _browser_headers,
    _proxies_for,
    extract_video_url,
)

SEGMENT_ATTEMPTS = 3
SEGMENT_BACKOFF_S = 1.0
MANIFEST_ATTEMPTS = SEGMENT_ATTEMPTS  # RT-TRANSPORTRETRY: same budget, same backoff
MAX_MANIFEST_BYTES = 4 * 1024 * 1024
# RT-SEGTIMEOUT: the segment lane's read budget when nobody pins it, and how
# much wider it goes while the pull rides a proxy. See SegmentDownloader._timeout.
SEGMENT_READ_TIMEOUT_SEC = 60
PROXY_READ_TIMEOUT_MULTIPLIER = 2

# RT-SEGMENT: what a connection says when it dies mid-body. The whole Failed card
# on the live hub read these on 2026-12-14: 15 rows filed `engine-failed` with a
# code of `segment fetch: ChunkedEncodingError: (... IncompleteRead ...)` /
# `SSLError` / `ConnectionError` against cache-*.gff.network through SOCKS — and
# this machine has config.widepipe.enabled=false, so there was no engine to fail.
# Same structural fault RT-4XX fixed one layer up: a layer guessing a class
# instead of naming the fact. requests' ConnectionError, Timeout and
# ChunkedEncodingError all descend from RequestException, which is an OSError, so
# isinstance covers them; urllib3's ProtocolError and IncompleteRead do not, so
# they are named here.
TRANSPORT_ERROR_NAMES = ("ProtocolError", "IncompleteRead", "SSL0MallocError",
                         "ConnectionResetError", "ConnectionAbortedError")


def _is_transport_error(error) -> bool:
    """A connection that died, as opposed to a request that was refused."""
    return isinstance(error, OSError) or type(error).__name__ in TRANSPORT_ERROR_NAMES


def segment_failure_name(error, item=None) -> str:
    """Which layer the segment lane blames for a fetch that never finished.

    Three answers, in order of who died: the hop (`proxy-down`), the origin
    before any status was answered (`hub-offline`), or the engine itself
    (`engine-failed`). `item` is what makes the first arm honest
    (RT-CIRCUITDROP): the hop is only blamed for a mid-stream reset when this
    item's fetch was actually routed through it, which is the same
    `_proxies_for` the fetch itself used, so the verdict and the socket cannot
    disagree. Without an item the pre-RT-CIRCUITDROP reading holds.
    """
    proxied = bool(_proxies_for(item)) if item else False
    if names_proxy_failure(error, proxied=proxied):
        return "proxy-down"
    if _is_transport_error(error):
        return "hub-offline"
    return "engine-failed"


def _range_owed_more(response, byte_range, got: int) -> bool:
    """Did the server owe us the whole span and send less of it?

    Only answerable when the 206 carried Content-Range, which names the object
    size: a span that ends inside the object owed `span` bytes, and a span that
    runs past the end owed only what is left (the usual last-segment shape, where
    a short body is correct and refusing it would fail a working download). With
    no header — and with a response object that has no headers attribute at all —
    this says no, which is exactly what the lane did before RT-SEGMENT.
    """
    header = (getattr(response, "headers", None) or {}).get("Content-Range")
    if not header:
        return False
    match = _CONTENT_RANGE_TOTAL_RE.search(str(header))
    if not match or match.group(1) == "*":
        return False
    size = int(match.group(1))
    if byte_range[1] >= size:
        return False        # the span runs past EOF: the short body is the answer
    return got < (byte_range[1] - byte_range[0] + 1)


def _http_failure(status) -> str:
    """Which SegmentError a 4xx answer becomes.

    RT-EXPIRED: a 410 on a manifest or a segment is the signed link dying, not
    the engine failing — no engine had been reached yet. Filing it
    as `engine-failed` sent the operator hunting for a missing mp4decrypt
    (measured: 8 `manifest http-410` rows against config.widepipe.enabled=false,
    where the engine was switched off entirely).
    """
    if status in DEAD_LINK_STATUSES:
        return "signing-expired"
    # RT-4XX: the same table the plain lane reads, so a 404 manifest or a 429
    # segment is named for the answer rather than blamed on the engine. What the
    # table calls hub-offline (5xx: unable to serve right now) stays
    # engine-failed here, which is where a 500 has always been filed and where
    # the retry path is built to meet it.
    named = http_error_class(status)
    return "engine-failed" if named == ErrorClass.HUB_OFFLINE.value else named


class SegmentError(Exception):
    def __init__(self, error: str, code: str):
        super().__init__(code)
        self.error = error
        self.code = code


def _cf_block(response) -> bool:
    """A Cloudflare 403 names itself: cf-mitigated on a managed challenge, or
    a cf-ray from the edge. That shape means the cf_clearance cookie is bound
    to a different User-Agent/session — a token refresh cannot fix it."""
    headers = response.headers
    if (headers.get("cf-mitigated") or "").strip():
        return True
    return bool((headers.get("cf-ray") or "").strip()) \
        and (headers.get("server") or "").lower() == "cloudflare"


def _cf_code(url: str, what: str) -> str:
    return (f"{what} 403 behind Cloudflare — cf_clearance is bound to a "
            f"different User-Agent/session: {_redact(url)}")


@dataclass(frozen=True)
class Track:
    kind: str
    height: int
    bandwidth: int
    init_url: str
    segments: tuple[str, ...]
    # Per-segment (start, end) byte ranges for EXT-X-BYTERANGE playlists,
    # parallel to `segments` (None for whole-file segments). The download
    # asks for exactly these ranges — a playlist-declared range is the unit,
    # not an invented chunk size (parity plan Phase 3).
    ranges: tuple = ()
    playlist_url: str = ""
    # The cenc:default_KID the representation's segments are encrypted with
    # (audit 3.4): a multi-KID service encrypts audio and video under
    # different KIDs, and the mux has to pick the key by it, not by position.
    # Empty when the manifest declares none (HLS carries no per-track KID).
    kid: str = ""
    # HLS master rendition/group identity. These are empty for DASH and media
    # playlists; they let choose_tracks keep the audio group belonging to the
    # selected video variant instead of picking an unrelated rendition.
    group_id: str = ""
    audio_group: str = ""


@dataclass
class ParsedManifest:
    kind: str
    tracks: tuple[Track, ...] = field(default_factory=tuple)
    # RT-CENCSNIFF: the encryption markers the playlist declared, METHOD first.
    # Empty means "nothing here says the bytes are encrypted" — not "plaintext":
    # a keyless fMP4 manifest is also not plaintext TS, and the two need
    # different sentences and different remedies.
    encrypted: tuple[str, ...] = ()


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _base_url(element, inherited: str) -> str:
    node = next((child for child in list(element) if _local(child.tag) == "baseurl"), None)
    if node is not None and (node.text or "").strip():
        return urljoin(inherited, node.text.strip())
    return inherited


def _content_kid(element) -> str:
    """The cenc:default_KID a direct-child ContentProtection declares (audit
    3.4). Direct children only: the adaption's KID and a representation's own
    KID are different answers, and the caller decides which wins."""
    for child in list(element):
        if _local(child.tag) != "contentprotection":
            continue
        kid = (child.get("{urn:mpeg:cenc:2013}default_KID")
               or child.get("default_KID") or "")
        if kid.strip():
            return kid.strip()
    return ""


def _segment_node(rep, adaptation, period, tag: str):
    """Merge a segment declaration by Representation > Adaptation > Period.

    Attributes are inherited independently, so a representation can override
    only `media` while retaining the adaptation's duration/timescale. Child
    nodes (notably SegmentTimeline, Initialization and SegmentURL) use the
    highest-precedence declaration of each local name.
    """
    nodes = []
    for element in (period, adaptation, rep):
        if element is None:
            continue
        node = next((child for child in list(element) if _local(child.tag) == tag), None)
        if node is not None:
            nodes.append(node)
    if not nodes:
        return None
    merged = ET.Element(nodes[-1].tag)
    for node in nodes:  # low precedence to high precedence
        merged.attrib.update(node.attrib)
    for node in reversed(nodes):  # high precedence children win by local name
        groups = {}
        for child in list(node):
            groups.setdefault(_local(child.tag), []).append(child)
        for local_name, children in groups.items():
            # SegmentURL is repeatable: override the lower-precedence group,
            # but retain every sibling within the winning declaration.
            if any(_local(existing.tag) == local_name for existing in list(merged)):
                continue
            for child in children:
                merged.append(deepcopy(child))
    return merged


def _track_from_representation(rep, base: str, kind: str, period_duration_ms: int = 0,
                               adaption_kid: str = "", adaptation=None, period=None,
                               max_segment_duration_ms: int = 0) -> Track | None:
    init = ""
    segments: list[str] = []
    segment_list = _segment_node(rep, adaptation, period, "segmentlist")
    template = _segment_node(rep, adaptation, period, "segmenttemplate")
    # Precedence is between declarations, not between syntax names. A
    # representation template overrides an adaptation list; within one element
    # the historical SegmentList-first choice is retained.
    for element in (rep, adaptation, period):
        if element is None:
            continue
        direct_list = next((c for c in list(element) if _local(c.tag) == "segmentlist"), None)
        direct_template = next((c for c in list(element) if _local(c.tag) == "segmenttemplate"), None)
        if direct_list is not None:
            template = None
            break
        if direct_template is not None:
            segment_list = None
            break
    if segment_list is not None:
        init_node = next((c for c in list(segment_list) if _local(c.tag) == "initialization"), None)
        if init_node is not None and init_node.get("sourceURL"):
            init = urljoin(base, init_node.get("sourceURL"))
        for node in segment_list:
            if _local(node.tag) == "segmenturl" and node.get("media"):
                segments.append(urljoin(base, node.get("media")))
    elif template is not None:
        init_tmpl = template.get("initialization")
        if init_tmpl:
            init = urljoin(base, _expand(init_tmpl, rep, 0))
        media_tmpl = template.get("media") or ""
        start = int(template.get("startNumber") or 1)
        timescale = int(template.get("timescale") or 1)
        timeline = next((c for c in list(template) if _local(c.tag) == "segmenttimeline"), None)
        numbers: list[tuple[int, int]] = []
        if timeline is not None:
            entries = [entry for entry in timeline if _local(entry.tag) == "s"]
            time_value = 0
            number = start
            for index, entry in enumerate(entries):
                duration = int(entry.get("d") or 0)
                repeat = int(entry.get("r") or 0)
                if entry.get("t") is not None:
                    time_value = int(entry.get("t"))
                if repeat >= 0:
                    count = repeat + 1
                else:
                    # r=-1 ends at the next explicit S@t, or at the Period
                    # boundary. Without either there is no finite expansion;
                    # name the malformed/unsupported manifest instead of
                    # silently returning an empty track or looping forever.
                    next_start = next((int(later.get("t")) for later in entries[index + 1:]
                                       if later.get("t") is not None), None)
                    period_end = (period_duration_ms * timescale / 1000
                                  if period_duration_ms else None)
                    end = next_start if next_start is not None else period_end
                    if not duration or end is None:
                        raise SegmentError(
                            "engine-failed", "segment timeline negative repeat has no finite end")
                    count = max(0, int((end - time_value + duration - 1) // duration))
                for _ in range(count):
                    numbers.append((number, time_value))
                    number += 1
                    time_value += duration
        else:
            duration = int(template.get("duration") or 0)
            if not duration and max_segment_duration_ms:
                # No duration and no timeline: fall back to the MPD's
                # maxSegmentDuration, converted into timescale units.
                duration = max(1, int((max_segment_duration_ms * timescale + 999) // 1000))
            if duration and period_duration_ms:
                # Ceiling, not floor: the last segment may be shorter than the
                # nominal duration but is still part of the Period.
                count = max(1, int((period_duration_ms * timescale + duration * 1000 - 1)
                                   // (duration * 1000)))
                numbers = [(start + i, i * duration) for i in range(count)]
        for number, time_value in numbers:
            segments.append(urljoin(base, _expand(media_tmpl, rep, number, time_value)))
    height = int(rep.get("height") or
                 (adaptation.get("height") if adaptation is not None else 0) or 0)
    bandwidth = int(rep.get("bandwidth") or
                    (adaptation.get("bandwidth") if adaptation is not None else 0) or 0)
    if not segments and not init:
        return None
    return Track(kind=kind, height=height, bandwidth=bandwidth,
                 init_url=init, segments=tuple(segments),
                 kid=_content_kid(rep) or adaption_kid)


def _duration_ms(value: str | None) -> int:
    match = re.match(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?", value or "")
    if not match:
        return 0
    hours, minutes, seconds = match.groups()
    return int(((int(hours or 0) * 60 + int(minutes or 0)) * 60 + float(seconds or 0)) * 1000)


_DASH_TOKEN = re.compile(
    r"\$(RepresentationID|Bandwidth|Number|Time)(?:%([0-9]*d))?\$?")


def _expand(template: str, rep, number: int, time_value: int = 0) -> str:
    values = {
        "RepresentationID": rep.get("id") or "",
        "Bandwidth": rep.get("bandwidth") or "",
        "Number": number,
        "Time": time_value,
    }

    def substitute(match):
        value = values[match.group(1)]
        format_spec = match.group(2)
        if not format_spec:
            return str(value)
        try:
            return ( "%" + format_spec) % value
        except (TypeError, ValueError):
            # An unknown/unsupported format stays visible rather than being
            # silently replaced with a different URL token.
            return match.group(0)

    return _DASH_TOKEN.sub(substitute, template)


def _kind_of(adaptation) -> str:
    content = (adaptation.get("contentType") or "").lower()
    mime = (adaptation.get("mimeType") or "").lower()
    if content == "audio" or mime.startswith("audio/"):
        return "audio"
    if content == "video" or mime.startswith("video/"):
        return "video"
    return "video"


def parse_dash(text: str, base_url: str) -> ParsedManifest:
    if len(text.encode("utf-8", "replace")) > MAX_MANIFEST_BYTES:
        raise SegmentError("engine-failed", "manifest too large")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as error:
        raise SegmentError("engine-failed", f"manifest parse: {error}") from error
    tracks: list[Track] = []
    root_base = _base_url(root, base_url)
    root_duration = _duration_ms(root.get("mediaPresentationDuration"))
    root_max_segment_duration = _duration_ms(root.get("maxSegmentDuration"))
    for period in (c for c in list(root) if _local(c.tag) == "period"):
        period_base = _base_url(period, root_base)
        period_duration = _duration_ms(period.get("duration")) or root_duration
        for adaptation in (c for c in list(period) if _local(c.tag) == "adaptationset"):
            adapting_base = _base_url(adaptation, period_base)
            kind = _kind_of(adaptation)
            adaption_kid = _content_kid(adaptation)
            reps = [c for c in list(adaptation) if _local(c.tag) == "representation"]
            for rep in reps:
                rep_base = _base_url(rep, adapting_base)
                track = _track_from_representation(rep, rep_base, kind, period_duration,
                                                   adaption_kid, adaptation, period,
                                                   root_max_segment_duration)
                if track:
                    tracks.append(track)
    if not tracks:
        raise SegmentError("engine-failed", "manifest declares no media segments")
    return ParsedManifest(kind="dash", tracks=tuple(tracks))


_KEY_METHOD = re.compile(r"METHOD=([A-Z0-9-]+)")
_KEY_FORMAT = re.compile(r'KEYFORMAT="([^"]+)"')


def _key_marker(line: str) -> str:
    """`METHOD[/KEYFORMAT]`, the two tokens that decide the remedy."""
    method = _KEY_METHOD.search(line)
    keyformat = _KEY_FORMAT.search(line)
    bits = [m.group(1) for m in (method, keyformat) if m]
    return "/".join(bits) or "unknown"


def _hls_attr(line: str, name: str) -> str:
    """Read one attribute from an EXT-X tag, respecting quoted commas."""
    attributes = line.split(":", 1)[1] if ":" in line else ""
    match = re.search(r'(?:^|,)' + re.escape(name) + r'=("([^"]*)"|[^,]*)',
                      attributes, re.IGNORECASE)
    if not match:
        return ""
    return match.group(2) if match.group(2) is not None else match.group(1)


def parse_hls(text: str, base_url: str, track_kind: str = "video") -> ParsedManifest:
    lines = [line.strip() for line in text.splitlines()]
    markers: list[str] = []
    for line in lines:
        if not line.startswith(("#EXT-X-KEY", "#EXT-X-SESSION-KEY")):
            continue
        marker = _key_marker(line)
        if marker.split("/")[0] == "NONE":
            continue      # METHOD=NONE clears an earlier key; the bytes are clear
        if marker not in markers:
            markers.append(marker)
    encrypted = tuple(markers[:3])
    variants: list[Track] = []
    renditions: list[Track] = []
    for index, line in enumerate(lines):
        if line.startswith("#EXT-X-MEDIA"):
            if (_hls_attr(line, "TYPE").upper() == "AUDIO"
                    and _hls_attr(line, "URI")):
                renditions.append(Track(
                    kind="audio", height=0,
                    bandwidth=int(_hls_attr(line, "BANDWIDTH") or 0),
                    init_url="", segments=(),
                    playlist_url=urljoin(base_url, _hls_attr(line, "URI")),
                    group_id=_hls_attr(line, "GROUP-ID"),
                ))
            continue
        if not line.startswith("#EXT-X-STREAM-INF"):
            continue
        resolution = re.search(r"RESOLUTION=(\d+)x(\d+)", line)
        bandwidth = re.search(r"BANDWIDTH=(\d+)", line)
        uri = next((candidate for candidate in lines[index + 1:]
                    if candidate and not candidate.startswith("#")), "")
        if not uri:
            continue
        variants.append(Track(
            kind="video",
            height=int(resolution.group(2)) if resolution else 0,
            bandwidth=int(bandwidth.group(1)) if bandwidth else 0,
            init_url="", segments=(),
            playlist_url=urljoin(base_url, uri),
            audio_group=_hls_attr(line, "AUDIO"),
        ))
    if variants:
        return ParsedManifest(kind="hls-master", tracks=tuple(variants + renditions),
                              encrypted=encrypted)

    init = ""
    segments: list[str] = []
    ranges: list = []
    pending: tuple[int, int] | None = None
    cursor = 0
    for line in lines:
        if line.startswith("#EXT-X-MAP"):
            match = re.search(r'URI="([^"]+)"', line)
            if match:
                init = urljoin(base_url, match.group(1))
            continue
        if line.startswith("#EXT-X-BYTERANGE"):
            match = re.search(r"EXT-X-BYTERANGE:(\d+)(?:@(\d+))?", line)
            if match:
                length = int(match.group(1))
                # No offset means "continue where the last range ended" in
                # the same file; the cursor only tracks byterange files.
                start = int(match.group(2)) if match.group(2) is not None else cursor
                pending = (start, start + length - 1)
            continue
        if line.startswith("#") or not line:
            continue
        segments.append(urljoin(base_url, line))
        if pending is not None:
            ranges.append(pending)
            cursor = pending[1] + 1
            pending = None
        else:
            ranges.append(None)
    if not segments:
        raise SegmentError("engine-failed", "HLS playlist declares no segments")
    return ParsedManifest(kind="hls", tracks=(Track(
        kind=track_kind, height=0, bandwidth=0, init_url=init,
        segments=tuple(segments), ranges=tuple(ranges)),),
        encrypted=encrypted)


def _body_manifest_kind(text: str) -> str | None:
    """Identify a manifest grammar from bounded body text, not its URL."""
    head = (text or "").lstrip()[:8192]
    if re.search(r"(?m)^#EXTM3U\b", head) or re.search(r"(?m)^#EXT-X-", head):
        return "hls"
    if re.search(r"<(?:[A-Za-z_][\w.-]*:)?MPD(?:\s|>)", head, re.IGNORECASE):
        return "dash"
    return None


def detect_manifest_kind(text: str, base_url: str = "", kind: str | None = None) -> str | None:
    """Return a body/hint/suffix manifest kind, or None when unknown."""
    body_kind = _body_manifest_kind(text)
    if body_kind:
        return body_kind
    hint = (kind or "").lower()
    if hint == "dash":
        return "dash"
    if hint in ("hls", "hls-master", "audio"):
        return "hls"
    path = urlsplit(base_url).path.lower()
    if path.endswith(".mpd"):
        return "dash"
    if path.endswith((".m3u8", ".m3u")):
        return "hls"
    return None


def parse_manifest(text: str, base_url: str, kind: str | None = None) -> ParsedManifest:
    detected = detect_manifest_kind(text, base_url, kind)
    if detected == "dash":
        return parse_dash(text, base_url)
    # Unknown input retains the historical HLS attempt; its parser will name
    # the absence of segments instead of silently selecting DASH by suffix.
    # An explicit audio hint is the one case where a media playlist can name
    # its only track's kind; unknown playlists remain video for compatibility.
    return parse_hls(text, base_url, "audio" if (kind or "").lower() == "audio" else "video")


def _audio_item_hint(item: dict) -> bool:
    metadata = item.get("metadata") or {}
    for source in (item, metadata):
        kind = str(source.get("kind") or source.get("mediaKind") or "").lower()
        if kind:
            return kind in ("audio", "music")
        mime = str(source.get("mimeType") or source.get("contentType") or "").lower()
        if mime:
            return mime.startswith("audio/")
    return False


def _parse_for_item(text: str, base_url: str, item: dict) -> ParsedManifest:
    """Parse with the original two-argument seam, then apply an audio hint."""
    parsed = parse_manifest(text, base_url)
    if getattr(parsed, "kind", None) == "hls" and _audio_item_hint(item):
        parsed = ParsedManifest(
            kind=parsed.kind,
            tracks=tuple(replace(track, kind="audio") for track in parsed.tracks),
            encrypted=parsed.encrypted)
    return parsed


def choose_tracks(parsed: ParsedManifest, max_height: int | None = None,
                  prefer_sd: bool = False) -> tuple[Track | None, Track | None]:
    video = [track for track in parsed.tracks if track.kind == "video"]
    audio = [track for track in parsed.tracks if track.kind == "audio"]
    if not video:
        video = audio
    if not video:
        return None, None
    if max_height:
        capped = [track for track in video if track.height and track.height <= max_height]
        video = capped or video
    if prefer_sd:
        chosen_video = min(video, key=lambda t: (t.height or 10**9, t.bandwidth))
    else:
        chosen_video = max(video, key=lambda t: (t.height, t.bandwidth))
    if chosen_video.audio_group:
        # A master can carry several audio groups. Never lend the selected
        # video a rendition belonging to a different group.
        audio = [track for track in audio
                 if track.group_id == chosen_video.audio_group]
    chosen_audio = max(audio, key=lambda t: t.bandwidth) if audio else None
    if chosen_audio is chosen_video:
        # Audio-only manifest: one track. Reporting it as video *and* audio
        # downloads it twice and muxes two audio streams in with no video.
        chosen_audio = None
    return chosen_video, chosen_audio


def cenc_requirement(parsed: ParsedManifest, url: str) -> SegmentError | None:
    """RT-CENCSNIFF: fail on the marker, not on the bytes.

    Measured 2026-12-16: 10 live rows read `engine-missing: manifest is not
    plaintext TS: a CENC engine is needed for its keys` — and every one of them
    had downloaded its whole segment ladder first, then thrown it away. The
    manifest says encryption at line N; the bytes only say "not TS" after the
    transport has been paid for, and they cannot tell AES-128 from CENC. So read
    the marker, name it with the host, and stop before a segment is requested.
    """
    if not parsed.encrypted:
        return None
    host = urlsplit(url).hostname or "manifest"
    return SegmentError(
        "engine-missing",
        f"cenc: {', '.join(parsed.encrypted)} at {host} - segments are encrypted "
        f"and no engine is configured to decrypt them; nothing fetched")


def looks_like_manifest(url: str, text: str | None = None) -> bool:
    """A stream manifest, not a file: the segment lane owns these even when no
    CENC engine is configured (parity plan Phase 3). When body text is
    available, its grammar wins over an extensionless or misleading URL."""
    if text is not None and _body_manifest_kind(text):
        return True
    path = urlsplit(str(url or "")).path.lower()
    return path.endswith((".m3u8", ".m3u", ".mpd"))


def _redact(url: str) -> str:
    split = urlsplit(url)
    return f"{split.scheme}://{split.netloc}{split.path}" if split.scheme else url


class SegmentDownloader:
    def __init__(self, jobs, disk, config: dict | None = None):
        self.jobs = jobs
        self.disk = disk
        self.config = config or {}

    # RT-SEGTIMEOUT: one scalar covered connect and read, and the read half is
    # what killed live pulls. Measured 2026-12-16, three segment fetches died in
    # the same way after delivering real bytes - 63.1 MB, 78.0 MB and 1.8 MB -
    # each labelled `ReadTimeout: SOCKSHTTPSConnectionPool(host='cache-slc-fbs-
    # 0{6,7,10}.gff.network', port=443): Read timed out. (read timeout=60.0)`.
    # Every hub pull here leaves the house through Tor (hidden_pull), and a
    # 60-second silence from an exit path is a different event from a 60-second
    # silence on the home line: a circuit can rebuild, a relay can migrate, and
    # the origin never had to be at fault. Widening the READ budget costs at
    # most one extra minute per true death and buys back a 78 MB pull, which is
    # the trade the operator already chose with "safe even if slow".
    #
    # The multiplier applies only while the knob is unset, so an operator who
    # pins widepipe.segmentTimeoutSec in config.json wins outright - the hub
    # does not silently override a number someone typed.
    def _timeout(self, proxies=None) -> float:
        pinned = (self.config.get("widepipe", {}) or {}).get("segmentTimeoutSec")
        read = float(pinned or SEGMENT_READ_TIMEOUT_SEC)
        if pinned is None and proxies:
            read *= PROXY_READ_TIMEOUT_MULTIPLIER
        return read

    def _get(self, url: str, headers: dict, proxies, *, allow_redirects: bool = True):
        return requests.get(url, headers=headers, proxies=proxies,
                            timeout=self._timeout(proxies), allow_redirects=allow_redirects)

    def _transport_retry(self, attempts: int, request):
        """Run one request, retrying only a silence. RT-TRANSPORTRETRY.

        The lane's documented `SEGMENT_ATTEMPTS` budget used to be reachable only
        by a `SegmentError`, and a dead socket does not raise one: `_download_one`
        re-raises requests' own exception. Probed against the real code —
        `SEGMENT_ATTEMPTS = 3`, requests issued = **1**.

        `request` is a zero-arg callable so each caller keeps its own arguments
        (the manifest's URL moves with each redirect, so it is closed over).
        The final failure is re-raised unchanged so `segment_failure_name` still
        sees the original exception type and no ledger word moves. A refusal never
        reaches here: a 4xx is returned as a status and turned into a SegmentError
        by the caller, so asking it three times is impossible by construction.
        """
        for attempt in range(1, attempts + 1):
            try:
                return request()
            except Exception as error:
                if not _is_transport_error(error) or attempt == attempts:
                    raise
                time.sleep(SEGMENT_BACKOFF_S * attempt)

    def _fetch_manifest(self, item: dict, url: str, allowed_redirects: int = 5):
        headers = _browser_headers(item)
        proxies = _proxies_for(item)
        current = url
        for _ in range(allowed_redirects + 1):
            # RT-TRANSPORTRETRY: the manifest was the lane's only request with no
            # retry at all — and it is the FIRST request the lane makes. Measured
            # 2026-12-16, all 36 rows this lane filed as `segment fetch: <Exc>`
            # carried bytesDone=0 AND segmentsFetched=0, so not one had finished a
            # segment when it died; the manifest was a legal suspect for every one
            # of them and never got asked twice.
            response = self._transport_retry(
                MANIFEST_ATTEMPTS,
                lambda u=current: self._get(u, headers, proxies,
                                            allow_redirects=False))
            if response.status_code in (301, 302, 303, 307, 308):
                location = response.headers.get("Location")
                response.close()
                if not location:
                    break
                current = urljoin(current, location)
                continue
            if response.status_code == 403:
                mitigated = _cf_block(response)
                response.close()
                return None, "cf-block" if mitigated else "expired"
            if response.status_code >= 400:
                response.close()
                # RT-EXPIRED: a 410 here was filed `engine-failed` — "the
                # decrypting engine failed" — for a URL that died before any
                # engine was reached (measured: 8 rows as "manifest http-410").
                # Same fact as the plain lane's 410, so same error name.
                raise SegmentError(_http_failure(response.status_code),
                                   f"manifest http-{response.status_code}")
            body = response.content[:MAX_MANIFEST_BYTES]
            final = response.url or current
            response.close()
            return (final, body.decode("utf-8", "replace")), None
        raise SegmentError("engine-failed", "manifest redirect loop")

    def _refresh_url(self, item: dict) -> str | None:
        page = item.get("pageUrl") or item.get("referer")
        if not page:
            return None
        try:
            response = self._get(page, _browser_headers(item), _proxies_for(item))
            if response.status_code != 200:
                return None
            fresh = extract_video_url(response.text, page)
            return fresh if fresh and fresh != item.get("url") else fresh
        except Exception:
            return None

    def _load(self, item: dict, url: str):
        loaded, expired = self._fetch_manifest(item, url)
        if expired == "cf-block":
            # UA-bound: re-scraping the page with the same jar hits the same wall.
            raise SegmentError("cf-block", _cf_code(url, "manifest"))
        if expired:
            fresh = self._refresh_url(item)
            if not fresh:
                raise SegmentError("signing-expired", f"manifest 403 and no fresh token: {_redact(url)}")
            loaded, expired = self._fetch_manifest(item, fresh)
            if expired == "cf-block":
                raise SegmentError("cf-block", _cf_code(fresh, "refreshed manifest"))
            if expired:
                raise SegmentError("signing-expired", f"manifest still 403 after refresh: {_redact(fresh)}")
        return loaded

    def _download_one(self, url: str, path: Path, headers, proxies,
                      byte_range=None) -> int:
        """One segment (or the init), resumed across attempts.

        RT-SEGMENT: the .part used to be deleted by the finally of whichever
        attempt broke, so a socket dying with 1.4 MB of a 2.1 MB segment on disk
        threw those bytes away and the next of the three attempts started at zero
        — measured 2026-12-14 on the live hub with IncompleteRead(1408241 bytes
        read, 685327 more expected) and two siblings broken at 1.8 MB and 474 KB
        on the same host, all through SOCKS. Every retry re-requested the whole
        span, which is how one flaky exit turns three attempts into one long
        failure. A surviving .part is now resumed with a Range, and a body that
        ends clean but short of the requested span is NAMED (segment-short-read)
        instead of concatenated short — the silent version of that produces a
        playable-looking file with a hole in the middle.
        """
        part = path.with_name(path.name + ".part")
        span = (byte_range[1] - byte_range[0] + 1) if byte_range is not None else None
        have = part.stat().st_size if part.exists() else 0
        if span is not None and have >= span:
            # Nothing left to ask for — and a Range at one past the end of a
            # span is the shape that earns a 416, so start the read again.
            part.unlink(missing_ok=True)
            have = 0
        if have:
            # Resume from where the disk actually is, not from what the last
            # attempt asked for: the file is the only witness that survives.
            range_start = (byte_range[0] + have) if byte_range is not None else have
            last = byte_range[1] if byte_range is not None else ""
            headers = {**headers, "Range": f"bytes={range_start}-{last}"}
        elif byte_range is not None:
            headers = {**headers, "Range": f"bytes={byte_range[0]}-{byte_range[1]}"}
        response = self._get(url, headers, proxies)
        keep_partial = False
        try:
            if response.status_code == 403:
                if _cf_block(response):
                    raise SegmentError("cf-block", _cf_code(url, "segment"))
                raise SegmentError("signing-expired", f"segment 403: {_redact(url)}")
            if response.status_code >= 400:
                raise SegmentError(_http_failure(response.status_code),
                                   f"segment http-{response.status_code}: {_redact(url)}")
            if byte_range is not None and response.status_code != 206:
                # An exact Range answered with a whole body would silently
                # duplicate every following piece in the concat — name it.
                raise SegmentError(
                    "byterange-ignored",
                    f"server answered {response.status_code} to an exact Range: {_redact(url)}")
            if have and response.status_code == 200:
                # Only reachable without a declared span: the server ignored the
                # resume Range and sent the whole body, so appending would
                # duplicate the bytes already on disk.
                have = 0
            written = 0
            with open(part, "ab" if have else "wb") as sink:
                for chunk in response.iter_content(64 * 1024):
                    if chunk:
                        sink.write(chunk)
                        written += len(chunk)
            total = have + written
            if span is not None and total < span and _range_owed_more(response, byte_range, total):
                # Clean end of body, short of a span the server itself said was
                # inside the object. Keep the bytes, name the shortfall, and let
                # the retry loop fetch the tail.
                keep_partial = True
                raise SegmentError("segment-short-read",
                                   f"{total} of {span} bytes at {_redact(url)}")
            part.replace(path)
            return total
        except Exception as error:
            # A break mid-body keeps what landed, because that is the whole point
            # of the exercise; a failure before any byte landed keeps nothing.
            if _is_transport_error(error) and part.exists() and part.stat().st_size > 0:
                keep_partial = True
            raise
        finally:
            response.close()
            if not keep_partial and part.exists():
                part.unlink(missing_ok=True)

    def _download_track(self, item, track: Track, name: str, directory: Path,
                        on_progress=None) -> tuple[Path, int]:
        headers = _browser_headers(item)
        proxies = _proxies_for(item)
        init_path = directory / f"{name}-init.m4s"
        pieces: list[Path] = []
        if track.init_url:
            # RT-TRANSPORTRETRY: the init is NOT inside the attempt loop below, so
            # a socket that died on it died for the whole item on its first byte —
            # and in this lane the init is the first byte request a track makes.
            # Found by the test for the loop arm: with the loop retried but not the
            # init, a dying _download_one still issued exactly ONE request.
            self._transport_retry(
                SEGMENT_ATTEMPTS,
                lambda: self._download_one(track.init_url, init_path,
                                           headers, proxies))
            pieces.append(init_path)
        for index, url in enumerate(track.segments, 1):
            path = directory / f"{name}-{index:04d}.m4s"
            byte_range = (track.ranges[index - 1]
                          if index - 1 < len(track.ranges) else None)
            for attempt in range(1, SEGMENT_ATTEMPTS + 1):
                try:
                    self._download_one(url, path, headers, proxies, byte_range)
                    break
                except SegmentError as error:
                    if error.error == "cf-block":
                        # A UA-bound 403: neither retries nor a page refresh
                        # change the binding, so name it on the first hit.
                        raise
                    if attempt == SEGMENT_ATTEMPTS:
                        # One refresh, then give up with the failing URL named.
                        fresh = self._refresh_url(item)
                        if fresh:
                            loaded, expired = self._fetch_manifest(item, fresh)
                            if not expired:
                                parsed = _parse_for_item(loaded[1], loaded[0], item)
                                refreshed_video, refreshed_audio = choose_tracks(
                                    parsed, item.get("maxHeight"), item.get("preferSd"))
                                refreshed_track = (refreshed_audio if name == "audio"
                                                   else refreshed_video)
                                if (name == "audio" and refreshed_track is None
                                        and refreshed_video is not None
                                        and refreshed_video.kind == "audio"):
                                    # Audio-only manifests use the primary
                                    # return; there is no second audio return.
                                    refreshed_track = refreshed_video
                                if refreshed_track and index <= len(refreshed_track.segments):
                                    url = refreshed_track.segments[index - 1]
                                    new_range = (
                                        refreshed_track.ranges[index - 1]
                                        if index - 1 < len(refreshed_track.ranges)
                                        else None)
                                    if new_range != byte_range:
                                        # RT-SEGMENT: a resume assumes the bytes
                                        # already on disk are the FRONT of this
                                        # exact span. A refreshed manifest that
                                        # moved the span means they are not, and
                                        # appending after them splices a hole the
                                        # concatenation cannot see.
                                        path.with_name(
                                            path.name + ".part").unlink(missing_ok=True)
                                    try:
                                        self._download_one(url, path, headers,
                                                           proxies, new_range)
                                        break
                                    except SegmentError:
                                        pass
                        # Keep the failure's own class: an http-500 segment
                        # is engine-failed; only a 403 is signing-expired.
                        raise SegmentError(error.error, error.code) from None
                    time.sleep(SEGMENT_BACKOFF_S * attempt)
                except Exception as error:
                    # RT-TRANSPORTRETRY: the arm above catches SegmentError, but a
                    # dead socket does not raise SegmentError — `_download_one`
                    # re-raises requests' own exception, so the whole attempt loop
                    # was stepped over. Probed against the real code: with
                    # SEGMENT_ATTEMPTS=3 configured, a ConnectionError on the first
                    # segment issued exactly ONE request. This hands the class that
                    # actually kills these items (ChunkedEncodingError,
                    # ConnectionError, SSLError, ReadTimeout — all 36 live rows) the
                    # budget the docstring already promised, and attempt two resumes
                    # from the .part RT-SEGMENT kept rather than re-paying it.
                    # The last attempt re-raises the ORIGINAL exception, not a
                    # SegmentError, so the catch-all in fetch() names the death
                    # exactly as it does today (`proxy-down` / `hub-offline` via
                    # segment_failure_name) and no ledger word moves.
                    # `_is_transport_error` also answers True for a plain OSError,
                    # so a local write error is retried too; it costs one second and
                    # two, then raises unchanged.
                    if not _is_transport_error(error) or attempt == SEGMENT_ATTEMPTS:
                        raise
                    time.sleep(SEGMENT_BACKOFF_S * attempt)
            else:
                raise SegmentError("engine-failed", f"segment failed: {_redact(url)}")
            pieces.append(path)
            if on_progress:
                on_progress(item["itemId"], sum(p.stat().st_size for p in pieces))
        if not pieces:
            raise SegmentError("engine-failed", "no segments downloaded")
        out = directory / f"{name}.mp4"
        with open(out, "wb") as sink:
            for piece in pieces:
                sink.write(piece.read_bytes())
        return out, len(track.segments)

    def fetch(self, item: dict, on_progress=None) -> dict:
        item_id = item["itemId"]
        subdir = self.jobs.item_subdir(item)
        part_path = self.disk.part_path(item["finalName"], subdir)
        temp = part_path.parent / f".{item_id}{SEGMENT_DIR_SUFFIX}"
        if temp.exists():
            shutil.rmtree(temp)
        temp.mkdir(parents=True, exist_ok=True)
        try:
            # RT-TRANSPORTRETRY: which request died. The catch-all below wraps the
            # WHOLE block — manifest fetch included — and hardcoded "segment fetch:",
            # so the one field that could have told the operator where the item died
            # was a guess: 36/36 live rows read "segment fetch" while carrying
            # segmentsFetched=0, and the label could not be falsified either way.
            stage = "manifest"
            loaded = self._load(item, item["url"])
            final_url, text = loaded
            parsed = _parse_for_item(text, final_url, item)
            if parsed.kind == "hls-master":
                master = parsed
                primary, alternate = choose_tracks(
                    master, item.get("maxHeight"), item.get("preferSd"))
                if _audio_item_hint(item) and alternate:
                    # An explicitly audio item wants the rendition, not the
                    # video variant that happens to reference the same group.
                    primary, alternate = alternate, None
                if not primary or not primary.playlist_url:
                    raise SegmentError("engine-failed", "HLS master has no playable variant")
                loaded = self._load(item, primary.playlist_url)
                final_url, text = loaded
                media = parse_hls(text, final_url)
                if _audio_item_hint(item) and media.tracks:
                    media = ParsedManifest(
                        kind=media.kind,
                        tracks=tuple(replace(track, kind="audio") for track in media.tracks),
                        encrypted=media.encrypted)
                tracks = list(media.tracks)
                if primary.kind == "audio" and tracks:
                    # Audio-only masters use the same primary transport field
                    # downstream, but must not have their only track relabeled
                    # as video merely because it occupies that field.
                    tracks[0] = replace(tracks[0], kind="audio")
                encrypted = list(master.encrypted) + list(media.encrypted)
                if alternate and alternate.playlist_url:
                    audio_loaded = self._load(item, alternate.playlist_url)
                    audio_media = parse_hls(audio_loaded[1], audio_loaded[0])
                    if audio_media.tracks:
                        tracks.append(replace(
                            audio_media.tracks[0], kind="audio",
                            group_id=alternate.group_id))
                        encrypted.extend(audio_media.encrypted)
                parsed = ParsedManifest(
                    kind="hls", tracks=tuple(tracks),
                    encrypted=tuple(dict.fromkeys(encrypted)))
            requirement = cenc_requirement(parsed, final_url)
            if requirement is not None:
                raise requirement
            video, audio = choose_tracks(parsed, item.get("maxHeight"), item.get("preferSd"))
            if not video:
                raise SegmentError("engine-failed", "manifest has no video track")
            stage = "segment"
            primary_name = "audio" if video.kind == "audio" else "video"
            video_path, count = self._download_track(
                item, video, primary_name, temp, on_progress=on_progress)
            audio_path = None
            if audio:
                audio_path, _ = self._download_track(
                    item, audio, "audio", temp, on_progress=on_progress)
            return {"video": str(video_path), "audio": str(audio_path) if audio_path else None,
                    "audioKid": audio.kid if audio else "",
                    "segments": count, "manifestUrl": final_url, "tempDir": str(temp)}
        except SegmentError:
            shutil.rmtree(temp, ignore_errors=True)
            raise
        except HeaderEncodeError as error:
            # Audit 2.4: the item's captured headers cannot ride the wire —
            # named with the header, not folded into the generic tail below.
            shutil.rmtree(temp, ignore_errors=True)
            raise SegmentError("engine-failed", str(error)) from error
        except Exception as error:  # noqa: BLE001 - one item's failure must be named
            shutil.rmtree(temp, ignore_errors=True)
            # RT-SEGMENT: no status was answered, so the hub did not reach the
            # origin — hub-offline — rather than the decrypting engine failing.
            # Only the label and the Failed card move: the ledger word is read
            # from the CODE ("<stage> fetch: ConnectionError: ..."). The stage
            # prefix is RT-TRANSPORTRETRY; no hint table keys on the word
            # "segment", so widening it to "manifest" moves no ledger verdict.
            # RT-PROXYDOWN first: a dead SOCKS tunnel IS a transport error, so
            # ordering decides the word - the hop before the origin or not.
            # RT-CIRCUITDROP moved the three arms into segment_failure_name so
            # the routing can be tested without a manifest, an engine and a
            # dead circuit all at once.
            name = segment_failure_name(error, item)
            raise SegmentError(name, f"{stage} fetch: {type(error).__name__}: {error}") from error
