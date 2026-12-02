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


def parse_manifest(text: str, base_url: str = "") -> Manifest:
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
