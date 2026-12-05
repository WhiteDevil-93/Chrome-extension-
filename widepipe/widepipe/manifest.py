"""Manifest parsing for synthetic fixtures and owned dev origins.

Parses MPD/HLS-shaped text into a neutral description: candidate media URLs,
protection system IDs, and declared licence endpoints. It does not fetch,
probe, or enumerate anything — the caller must pass URLs through
assert_allowed() before any request.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from urllib.parse import urljoin


@dataclass(frozen=True)
class Manifest:
    kind: str
    base_url: str
    media_urls: list[str] = field(default_factory=list)
    licence_urls: list[str] = field(default_factory=list)
    protection_schemes: list[str] = field(default_factory=list)
    pssh: list[str] = field(default_factory=list)
    live: bool = False

    def resolved_media(self) -> list[str]:
        return [urljoin(self.base_url, u) for u in self.media_urls]

    def resolved_licences(self) -> list[str]:
        return [urljoin(self.base_url, u) for u in self.licence_urls]


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


# M-18: manifest bytes are remote bytes. The body cap and the DTD rejection run
# before expat sees the text: expat expands entities at parse time, so a
# DOCTYPE/ENTITY pair is an entity-explosion vector, not a curiosity. The depth
# cap runs after the parse, where the tree is bounded but cheap to walk.
MAX_MANIFEST_BYTES = 4 * 1024 * 1024
MAX_MANIFEST_DEPTH = 64


def guard_manifest_text(text: str) -> None:
    if len(text.encode("utf-8", "replace")) > MAX_MANIFEST_BYTES:
        raise ValueError(f"manifest exceeds {MAX_MANIFEST_BYTES} bytes")
    if re.search(r"<!\s*(DOCTYPE|ENTITY)", text, re.IGNORECASE):
        raise ValueError("manifest carries a DTD or entity declaration; refusing to parse")


def _manifest_depth(root) -> int:
    deepest = 0
    stack = [(root, 0)]
    while stack:
        element, depth = stack.pop()
        if depth > deepest:
            deepest = depth
        if deepest > MAX_MANIFEST_DEPTH:
            raise ValueError(f"manifest tree deeper than {MAX_MANIFEST_DEPTH}")
        for child in element:
            stack.append((child, depth + 1))
    return deepest


def parse_manifest(text: str, base_url: str = "") -> Manifest:
    guard_manifest_text(text)
    stripped = text.lstrip()
    if stripped.startswith("#EXTM3U"):
        return _parse_hls(text, base_url)
    if stripped.startswith("<"):
        return _parse_mpd(text, base_url)
    return Manifest(kind="unknown", base_url=base_url)


def _parse_hls(text: str, base_url: str) -> Manifest:
    media, licences, keys = [], [], []
    live = "#EXT-X-ENDLIST" not in text
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            if line.startswith("#EXT-X-KEY"):
                match = re.search(r'URI="([^"]+)"', line)
                if match:
                    keys.append(match.group(1))
            continue
        media.append(line)
    return Manifest(kind="hls", base_url=base_url, media_urls=media,
                    licence_urls=licences, protection_schemes=[], live=live)


def _parse_mpd(text: str, base_url: str) -> Manifest:
    root = ET.fromstring(text)
    _manifest_depth(root)
    media, licences, schemes, pssh = [], [], [], []
    for element in root.iter():
        tag = _local(element.tag)
        value = (element.text or "").strip()
        if tag == "baseurl" and value:
            base_url = urljoin(base_url, value) if base_url else value
            media.append(value)
        elif tag in ("laurl", "licenseurl", "licenceurl") and value:
            licences.append(value)
        elif tag == "pssh" and value:
            pssh.append(value)
        elif tag == "contentprotection":
            scheme = element.attrib.get("schemeIdUri", "")
            if scheme:
                schemes.append(scheme.lower())
        for name, attr in element.attrib.items():
            if _local(name) in ("licenseurl", "licenceurl", "laurl") and attr:
                licences.append(attr)
    live = root.attrib.get("type", "").lower() == "dynamic"
    return Manifest(kind="dash", base_url=base_url, media_urls=media,
                    licence_urls=licences, protection_schemes=schemes,
                    pssh=pssh, live=live)
