"""The shared shape of a discovery: one URL, the lane that found it, why.

One media vocabulary lives here (extension → kind) because five finders that
disagree about what ``.ts`` is produce findings nobody can merge. The sets match
the sniffer's: transport segments (``.ts``) are media, a stray ``.json`` is not,
and manifests are their own kind so the acquisition handoff can tell a playlist
from a payload.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

from ..core import policy
from ..core.logbook import Logbook
from ..core.targets import guard

VIDEO_EXTENSIONS = frozenset(
    {"mp4", "m4v", "webm", "mov", "mkv", "avi", "flv", "wmv", "ts", "m2ts", "3gp", "ogv"}
)
AUDIO_EXTENSIONS = frozenset({"mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac"})
IMAGE_EXTENSIONS = frozenset({"jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"})
MANIFEST_EXTENSIONS = frozenset({"m3u8", "mpd"})

AD_PATH_RE = re.compile(r"(?:^|/)(?:ads?|advert(?:ising)?|sponsor(?:ed)?|promoted)(?:[/_.-]|$)", re.I)
AD_HOST_RE = re.compile(r"(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|creative\.sexchatters\.com|exdynsrv\.com)$", re.I)
AD_PAGE_RE = re.compile(
    r"(?:^|[?&])(?:trafficType=interstitial|usePreroll=1|campaignType=easylink|creativeId=|smartpopId=|masterSmartpopId=|idzone=)",
    re.I,
)


def is_ad_url(url: str, page_url: str | None = None) -> bool:
    """Whether a URL or its owning page is an ad asset rather than content."""
    for candidate in (url, page_url):
        if not candidate:
            continue
        try:
            parsed = urlsplit(candidate)
        except ValueError:
            continue
        if (AD_PATH_RE.search(parsed.path) or AD_HOST_RE.search(parsed.hostname or "")
                or AD_PAGE_RE.search(parsed.query)):
            return True
    return False


KIND_VIDEO = "video"
KIND_AUDIO = "audio"
KIND_IMAGE = "image"
KIND_MANIFEST = "playlist"

__all__ = [
    "AUDIO_EXTENSIONS",
    "IMAGE_EXTENSIONS",
    "KIND_AUDIO",
    "KIND_IMAGE",
    "KIND_MANIFEST",
    "KIND_VIDEO",
    "MANIFEST_EXTENSIONS",
    "VIDEO_EXTENSIONS",
    "Finding",
    "TechniqueRefused",
    "absolutize",
    "media_kind",
    "is_ad_url",
    "require",
]


class TechniqueRefused(RuntimeError):
    """The policy table refused this technique for this origin; nothing was read."""

    def __init__(self, url: str, technique: str, decision: policy.Decision):
        self.url = url
        self.technique = technique
        self.decision = decision
        super().__init__(
            f"{technique} refused for {urlsplit(url).netloc}: {decision.reason}"
        )


@dataclass(frozen=True)
class Finding:
    """One discovered media URL. ``meta`` is a read-only hint bag, never a credential."""

    url: str
    technique: str
    kind: str | None = None
    title: str | None = None
    meta: Mapping[str, object] = field(default_factory=dict)


def media_kind(url: str) -> str | None:
    """Classify a URL by the extension in its path — query strings lie, paths don't."""
    if is_ad_url(url):
        return None
    path = urlsplit(url).path.lower()
    _, _, tail = path.rpartition(".")
    ext = tail.split("/")[0]
    if ext in VIDEO_EXTENSIONS:
        return KIND_VIDEO
    if ext in AUDIO_EXTENSIONS:
        return KIND_AUDIO
    if ext in IMAGE_EXTENSIONS:
        return KIND_IMAGE
    if ext in MANIFEST_EXTENSIONS:
        return KIND_MANIFEST
    # Pedohub and similar players use extensionless stream endpoints such as
    # /stream/<id>/80p. They are media endpoints, not ordinary page URLs;
    # keep the fallback narrow so /watch/ and other HTML pages are not guessed.
    parts = [part for part in path.split("/") if part]
    if len(parts) >= 2 and parts[0] in {"stream", "streams"}:
        return KIND_VIDEO
    return None


def absolutize(base_url: str, ref: str) -> str | None:
    """Resolve ``ref`` against the page, keeping only what we could ever fetch."""
    if not ref or ref.startswith(("data:", "blob:", "javascript:", "#", "about:")):
        return None
    try:
        absolute = urljoin(base_url, ref.strip())
    except ValueError:
        return None
    if urlsplit(absolute).scheme not in ("http", "https"):
        return None
    return absolute


def require(url: str, technique: str, targets: dict | None, logbook: Logbook | None) -> None:
    """Gate a technique on the policy table: allow it, or stop with a named reason.

    The page lanes (Group 3) read documents the caller already holds, but they
    still ask: a refusal here means the technique would be *used* on an origin
    that has not earned it, and that is a classified stop, not a warning.
    """
    guard(url, targets)
    decision = policy.decide(url, technique, targets)
    if logbook is not None:
        logbook.decide(technique, decision, url=url)
    if not decision.allowed:
        raise TechniqueRefused(url, technique, decision)
