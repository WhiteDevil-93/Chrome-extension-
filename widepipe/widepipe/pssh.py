"""PSSH / init.kid extraction from MP4 init segments, DASH MPD, and HLS.

Pure parsing. No cryptography, no key derivation, no network calls. The KIDs
are only identifiers handed to a plugin through AcquireContext.
"""

from __future__ import annotations

import base64
import re
import struct
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from uuid import UUID

from .manifest import guard_manifest_text

WIDEVINE_SYSTEM_ID = UUID("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")


@dataclass(frozen=True)
class PsshRecord:
    system_id: UUID
    kids: tuple[UUID, ...]
    source: str


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _uuid_from_bytes(raw: bytes) -> UUID | None:
    return UUID(bytes=raw) if len(raw) == 16 else None


def _parse_pssh_body(body: bytes, source: str) -> PsshRecord | None:
    """body starts at the 4-byte version/flags field of a pssh box."""
    if len(body) < 20:
        return None
    version = body[0]
    system_id = _uuid_from_bytes(body[4:20])
    if system_id is None:
        return None
    offset = 20
    kids: list[UUID] = []
    if version > 0 and len(body) >= offset + 4:
        count = struct.unpack(">I", body[offset:offset + 4])[0]
        offset += 4
        count = min(count, 64)  # clamp: never trust a lying count
        for _ in range(count):
            if offset + 16 > len(body):
                break
            kid = _uuid_from_bytes(body[offset:offset + 16])
            if kid:
                kids.append(kid)
            offset += 16
    return PsshRecord(system_id=system_id, kids=tuple(kids), source=source)


def _walk_boxes(data: bytes):
    offset = 0
    while offset + 8 <= len(data):
        size = struct.unpack(">I", data[offset:offset + 4])[0]
        kind = data[offset + 4:offset + 8]
        header = 8
        if size == 1 and offset + 16 <= len(data):
            size = struct.unpack(">Q", data[offset + 8:offset + 16])[0]
            header = 16
        elif size == 0:
            size = len(data) - offset
        if size < header or offset + size > len(data):
            break  # malformed length: clamp rather than walk off the buffer
        yield kind, data[offset + header:offset + size]
        offset += size


def pssh_from_mp4(init: bytes) -> list[PsshRecord]:
    """Extract PSSH boxes from an ISO-BMFF init segment (moov)."""
    found: list[PsshRecord] = []
    for kind, body in _walk_boxes(init or b""):
        if kind == b"moov":
            for child_kind, child_body in _walk_boxes(body):
                if child_kind == b"pssh":
                    record = _parse_pssh_body(child_body, "mp4:moov/pssh")
                    if record:
                        found.append(record)
        elif kind == b"pssh":
            record = _parse_pssh_body(body, "mp4:pssh")
            if record:
                found.append(record)
    return found


def _pssh_payload(raw: bytes) -> bytes:
    """Accept a complete pssh box (what DASH cenc:pssh carries per ISO/IEC
    23001-7, and what a CDM library parses) or an already-bare body; return
    the body starting at version/flags. Bare bodies are a fixture-era shape
    that some manifests still use."""
    if len(raw) >= 8 and raw[4:8] == b"pssh":
        return raw[8:]
    return raw


def pssh_from_mpd(text: str) -> list[PsshRecord]:
    found: list[PsshRecord] = []
    # M-18: the KID collector sees the same remote bytes as the manifest parse;
    # the size/Dtd guard runs before expat does, on both parse attempts.
    guard_manifest_text(text)
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        # MPDs in the wild often use cenc:/dashif: prefixes without declaring
        # their namespaces. Bind the common ones and retry rather than losing
        # every KID in a manifest that is otherwise well-formed.
        declared = []
        for prefix, uri in (("cenc", "urn:mpeg:cenc:2013"),
                            ("dashif", "https://dashif.org/identifiers")):
            if f"{prefix}:" in text and f'xmlns:{prefix}=' not in text:
                declared.append(f'xmlns:{prefix}="{uri}"')
        if not declared:
            return found
        amended = text.replace("<MPD", "<MPD " + " ".join(declared), 1)
        try:
            root = ET.fromstring(amended)
        except ET.ParseError:
            return found
    for element in root.iter():
        if _local(element.tag) == "pssh" and (element.text or "").strip():
            try:
                raw = base64.b64decode(element.text.strip(), validate=True)
            except (ValueError, base64.binascii.Error):
                continue
            record = _parse_pssh_body(_pssh_payload(raw), "dash:cenc:pssh")
            if record:
                found.append(record)
        for name, value in element.attrib.items():
            if _local(name) in ("default_kid", "kid") and value:
                try:
                    kid = UUID(str(value).strip().lower().removeprefix("0x"))
                except ValueError:
                    continue
                found.append(PsshRecord(WIDEVINE_SYSTEM_ID, (kid,), "dash:default_KID"))
    return found


def pssh_from_hls(text: str) -> list[PsshRecord]:
    found: list[PsshRecord] = []
    for line in (text or "").splitlines():
        if not line.startswith("#EXT-X-KEY"):
            continue
        match = re.search(r'KEYID=(?:0x)?([0-9a-fA-F-]{32,36})', line)
        if not match:
            continue
        try:
            kid = UUID(match.group(1).replace("-", ""))
        except ValueError:
            continue
        found.append(PsshRecord(WIDEVINE_SYSTEM_ID, (kid,), "hls:KEYID"))
    return found


def extract_kids(manifest_text: str = "", init_bytes: bytes = b"",
                 kind: str = "dash") -> list[UUID]:
    """Return unique KIDs in encounter order. Deduplicates across sources."""
    records: list[PsshRecord] = []
    if init_bytes:
        records.extend(pssh_from_mp4(init_bytes))
    if kind == "dash":
        records.extend(pssh_from_mpd(manifest_text))
    elif kind == "hls":
        records.extend(pssh_from_hls(manifest_text))
    seen: set[UUID] = set()
    ordered: list[UUID] = []
    for record in records:
        for kid in record.kids:
            if kid not in seen:
                seen.add(kid)
                ordered.append(kid)
    return ordered


def widevine_only(records: list[PsshRecord]) -> list[PsshRecord]:
    return [r for r in records if r.system_id == WIDEVINE_SYSTEM_ID]
