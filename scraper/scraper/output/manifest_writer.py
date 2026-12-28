"""Handoff: the scraper ends at a manifest widepipe can read.

The discovery engine never acquires. It describes: what media a page evidenced,
and what acquisition needs to fetch it under the same authorized session. The
description has to be in a form widepipe's own parser accepts
(:func:`widepipe.manifest.parse_manifest`), which is HLS or MPD text — a JSON
envelope would come back ``kind="unknown"`` and be silently empty, so the
acquisition metadata that has no HLS element goes in a sidecar instead of being
smuggled into the playlist body.

Two rails make the handoff trustworthy rather than merely convenient. Every URL
is allowlist-guarded at *emit* time, so a manifest that names a host outside the
allowlist cannot be produced at all — the handoff cannot launder a URL past the
allowlist. And the sidecar names the session an item needs rather than copying
credentials into a file: a discovery run's output is a durable artifact, and an
artifact whose contents would be a liability if it leaked is the wrong shape.
"""

from __future__ import annotations

import json
import math
import re
import xml.etree.ElementTree as ET
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import ClassVar
from urllib.parse import urljoin
from xml.sax.saxutils import escape

from ..core.targets import guard
from ..detectors.base import is_ad_url
from ..toolkit import redact

HLS_HEADER = "#EXTM3U"
HLS_VERSION = "#EXT-X-VERSION:3"
HLS_ENDLIST = "#EXT-X-ENDLIST"
# Comment prefix for the per-item record. widepipe's parser skips comment lines,
# so this is metadata that survives a round trip without being mistaken for media.
META_PREFIX = "#AB-DOWNLOAD"
MIN_TARGET_DURATION = 1

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _safe_name(name: str) -> str:
    """M-93: a basename from any caller string, in cli.default_name's charset."""
    cleaned = _SAFE_NAME_RE.sub("-", str(name)).strip("-.")
    return cleaned or "manifest"

# Headers that are credentials rather than request shape. The manifest names the
# session to ride; it does not copy the session out of the bank.
CREDENTIAL_HEADERS = frozenset({"cookie", "authorization", "proxy-authorization"})
_BAD_TITLE_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]")


def _clean_title(value: object) -> str:
    """One line of XML-safe text for HLS EXTINF and MPD attributes."""
    text = "" if value is None else str(value)
    return re.sub(r"\s+", " ", _BAD_TITLE_CHARS.sub("", text)).strip()


def _duration_seconds(value: object) -> float:
    """HLS durations are finite and nonnegative; malformed metadata means 0."""
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return number if math.isfinite(number) and number > 0 else 0.0


WIDEVINE_SYSTEM_ID = "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"

__all__ = [
    "CREDENTIAL_HEADERS",
    "HLS_HEADER",
    "META_PREFIX",
    "WIDEVINE_SYSTEM_ID",
    "AcquisitionItem",
    "Handoff",
    "ManifestWriter",
    "render_hls",
    "render_mpd",
    "sidecar",
    "write_pair",
]


@dataclass(frozen=True)
class AcquisitionItem:
    """One discovered media URL plus everything needed to fetch it again."""

    url: str
    headers: tuple[tuple[str, str], ...] = ()
    referer: str | None = None
    session: str | None = None
    title: str | None = None
    duration: float | None = None
    licence_urls: tuple[str, ...] = ()
    pssh: str | None = None
    protection_scheme: str | None = None

    def acquisition_headers(self) -> tuple[tuple[str, str], ...]:
        """Request shape minus anything that is a credential."""
        return tuple(
            (name, value)
            for name, value in self.headers
            if name.lower() not in CREDENTIAL_HEADERS
        )

    def request_log(self) -> str:
        """One redacted line naming this item, for the logbook."""
        return f"{redact(self.url)} session={self.session or 'none'}"


@dataclass(frozen=True)
class Handoff:
    """What one run hands over: a manifest, its sidecar, and the items."""

    manifest: str = ""
    sidecar: dict = field(default_factory=dict)
    items: tuple[AcquisitionItem, ...] = ()
    format: str = "hls"

    def __len__(self) -> int:
        return len(self.items)


def _checked(items: Sequence[AcquisitionItem], targets: dict | None) -> tuple[AcquisitionItem, ...]:
    """Refuse the whole batch if any URL in it leaves the allowlist.

    Checking before rendering, and checking licence URLs as well as media URLs,
    is what stops a manifest from being a way to get widepipe to request a host
    the operator never listed.
    """
    checked = tuple(item for item in items if not is_ad_url(item.url, item.referer))
    for item in checked:
        guard(item.url, targets)
        for licence in item.licence_urls:
            guard(licence, targets)
    return checked


def render_hls(
    items: Iterable[AcquisitionItem], targets: dict | None = None, *, live: bool = False
) -> str:
    """A valid media playlist, one entry per item, parseable by widepipe.

    Each item's metadata rides as a :data:`META_PREFIX` comment — widepipe skips
    comments for media but the record survives a text round trip for anything
    that wants the headers or the session hint without the sidecar.
    """
    checked = _checked(items, targets)
    durations = [_duration_seconds(item.duration) for item in checked]
    titles = [_clean_title(item.title) for item in checked]
    target = max(MIN_TARGET_DURATION, math.ceil(max(durations, default=0.0)))
    lines = [HLS_HEADER, HLS_VERSION, f"#EXT-X-TARGETDURATION:{target}"]
    for index, item in enumerate(checked):
        record = {
            "i": index,
            "session": item.session,
            # M-51: the referer is a hint, and hints that carry signed queries
            # ship the session in the file. Redact it like every other logged
            # URL; the session name above is the bank's label, not its bytes.
            "referer": redact(item.referer) if item.referer else None,
            "headers": list(item.acquisition_headers()),
        }
        if titles[index]:
            record["title"] = titles[index]
        lines.append(f"{META_PREFIX}:{json.dumps(record, separators=(',', ':'))}")
        lines.append(f"#EXTINF:{durations[index]:.3f},{escape(titles[index])}")
        lines.append(item.url)
    if not live:
        lines.append(HLS_ENDLIST)
    return "\n".join(lines) + "\n"


def render_mpd(
    items: Iterable[AcquisitionItem], targets: dict | None = None, *, live: bool = False
) -> str:
    """An MPD whose BaseURL entries are the media and whose rights ride along.

    widepipe's MPD branch reads ``BaseURL`` as media, ``ContentProtection
    schemeIdUri`` as the protection scheme, ``LAURL``/``licenseURL`` as licence
    endpoints and ``pssh`` as the blob — so a protected discovery reaches
    acquisition with its licence story intact rather than as a bare URL.
    """
    checked = _checked(items, targets)
    period = ET.Element("Period", {"id": "p0"})
    for index, item in enumerate(checked):
        adaptation = ET.SubElement(period, "AdaptationSet", {"mimeType": "video/mp4"})
        representation = ET.SubElement(
            adaptation, "Representation", {"id": _clean_title(item.title) or f"v{index}"}
        )
        ET.SubElement(representation, "BaseURL").text = item.url
        attributes: dict[str, str] = {}
        if item.protection_scheme:
            attributes["schemeIdUri"] = item.protection_scheme
        protection = ET.SubElement(representation, "ContentProtection", attributes)
        for licence in item.licence_urls:
            ET.SubElement(protection, "LAURL").text = licence
        if item.pssh:
            ET.SubElement(protection, "pssh").text = item.pssh
    properties = {"xmlns": "http://dashif.org/schema/2019/mpd4/"}
    if live:
        properties["type"] = "dynamic"
    root = ET.Element("MPD", properties)
    root.append(period)
    return _to_string(root)


def sidecar(
    items: Iterable[AcquisitionItem], targets: dict | None = None
) -> dict[str, dict[str, object]]:
    """Per-URL acquisition metadata, keyed by absolute URL.

    Credential headers are dropped and replaced by the session hint, so this
    object can be written to disk and shipped to a hub without turning the
    discovery output into a secret.
    """
    checked = _checked(items, targets)
    record: dict[str, dict[str, object]] = {}
    for item in checked:
        record[item.url] = {
            "headers": list(item.acquisition_headers()),
            "referer": redact(item.referer) if item.referer else None,
            "session": item.session,
            "title": item.title,
            "licences": list(item.licence_urls),
            "protection_scheme": item.protection_scheme,
        }
    return record


class ManifestWriter:
    """Emit the pair (manifest, sidecar) for one discovery run."""

    FILE_SUFFIXES: ClassVar[dict[str, str]] = {"hls": ".m3u8", "dash": ".mpd"}

    def __init__(self, targets: dict | None = None) -> None:
        self.targets = targets

    def build(
        self, items: Iterable[AcquisitionItem], *, fmt: str = "hls", live: bool = False
    ) -> Handoff:
        # One filtered collection owns all three outputs. Returning the
        # original tuple let an ad reach Handoff.items after the manifest and
        # sidecar had already rejected it.
        checked = _checked(tuple(items), self.targets)
        if fmt == "hls":
            manifest = render_hls(checked, self.targets, live=live)
        elif fmt == "dash":
            manifest = render_mpd(checked, self.targets, live=live)
        else:
            raise ValueError(f"unknown manifest format {fmt!r}; want 'hls' or 'dash'")
        return Handoff(
            manifest=manifest,
            sidecar=sidecar(checked, self.targets),
            items=checked,
            format=fmt,
        )

    def write(
        self,
        directory: str | Path,
        name: str,
        items: Iterable[AcquisitionItem],
        *,
        fmt: str = "hls",
        live: bool = False,
    ) -> tuple[Path, Path]:
        """Write ``<name><suffix>`` and ``<name>.sidecar.json``; return both paths."""
        built = self.build(items, fmt=fmt, live=live)
        where = Path(directory)
        where.mkdir(parents=True, exist_ok=True)
        # M-93: write/write_pair are public and `name` arrives from callers that
        # may not have thought about separators — cli.default_name sanitises,
        # the API did not. Same character set, applied here too.
        name = _safe_name(name)
        manifest_path = where / f"{name}{self.FILE_SUFFIXES[built.format]}"
        sidecar_path = where / f"{name}.sidecar.json"
        # M-51: the pair lands atomically — each file via temp+rename, sidecar
        # first so the manifest is the last thing to appear: a reader that sees
        # the manifest can always find its sidecar beside it.
        tmp_sidecar = sidecar_path.with_name(sidecar_path.name + ".tmp")
        tmp_manifest = manifest_path.with_name(manifest_path.name + ".tmp")
        tmp_sidecar.write_text(
            json.dumps(built.sidecar, indent=2, sort_keys=True), encoding="utf-8"
        )
        tmp_manifest.write_text(built.manifest, encoding="utf-8")
        tmp_sidecar.replace(sidecar_path)
        tmp_manifest.replace(manifest_path)
        return manifest_path, sidecar_path


def write_pair(
    directory: str | Path,
    name: str,
    items: Iterable[AcquisitionItem],
    targets: dict | None = None,
    *,
    fmt: str = "hls",
    live: bool = False,
) -> tuple[Path, Path]:
    """Module-level convenience over :meth:`ManifestWriter.write`."""
    return ManifestWriter(targets).write(directory, name, items, fmt=fmt, live=live)


def absolutize(base: str, href: str) -> str:
    """Resolve a discovered href against the page it was found on."""
    return urljoin(base, href)


def _to_string(element: ET.Element) -> str:
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(
        element, encoding="unicode"
    )
