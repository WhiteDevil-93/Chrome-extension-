"""Disk — .part lifecycle, collision disambiguation, atomic swap, hash.

Design doc: hub-design.md §H4 (collision semantics, path-traversal armor)
and §H3 §3c (.part is the in-flight artifact; renamed on complete).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Optional
from urllib.parse import unquote, urlsplit

from .media_kinds import KIND_CONTAINERS

CHUNK_SIZE = 1024 * 1024  # 1 MiB aligned chunks — H3 §3c

_SANITIZE_RE = re.compile(r"[^A-Za-z0-9._\- \w()]", re.UNICODE)
FILENAME_STEM_MAX_UTF16_UNITS = 200

# The segment lane's workspace, named `.<itemId>-segments` beside its .part by
# widepipe_segments.fetch. One constant because two owners (disk's startup
# sweep and the lanes' rmtree) have to agree on what counts as litter.
SEGMENT_DIR_SUFFIX = "-segments"


def _truncate_utf16(value: str, max_units: int = FILENAME_STEM_MAX_UTF16_UNITS) -> str:
    encoded = value.encode("utf-16-le")
    if len(encoded) <= max_units * 2:
        return value
    truncated = encoded[: max_units * 2]
    text = truncated.decode("utf-16-le", "surrogatepass")
    if text and 0xD800 <= ord(text[-1]) <= 0xDBFF:
        text = text[:-1]
    return text


def sanitize_filename(name: str, fallback: str = "untitled") -> str:
    """Path-traversal armor — design H4: [A-Za-z0-9._ -] + unicode, no path
    separators, no '..'. Anything else collapses to the fallback."""
    if not name:
        return fallback
    cleaned = _SANITIZE_RE.sub("", name).strip()
    cleaned = cleaned.replace("..", "_")
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .-")
    cleaned = _truncate_utf16(cleaned).strip(" .-")
    if not cleaned:
        return fallback
    return cleaned


MANIFEST_CONTAINER_EXT = {".m3u8": ".mp4", ".m3u": ".mp4", ".mpd": ".mp4", ".ism": ".mp4", ".mss": ".mp4"}
KNOWN_NAME_SUFFIXES = tuple(sorted(
    {f".{extension}" for extensions in KIND_CONTAINERS.values() for extension in extensions}
    | set(MANIFEST_CONTAINER_EXT),
    key=len,
    reverse=True,
))

# SMARTNAMING-1 (hub side, so it helps today's extension build too): the
# <video> element's own fallback text arrived as the title for 67 of 710 named
# rows in the deployed library, all off imagecdn.clips4sale.com. SMARTNAMING-2:
# a console re-enqueue carries no title, so the row was named from its own
# itemId — "retry-item-<uuid>-<ts>" on disk, 27 rows.
JUNK_HINT_RE = re.compile(
    r"^(?:null|undefined|none|n/?a|no title|missing|untitled)$"
    r"|your browser (?:does not|doesn'?t) support"
    r"|does not support the video"
    r"|the video tag"
    r"|^(?:retry-)+item-[0-9a-f-]{16,}",
    re.IGNORECASE,
)
_SLUG_LETTER_RUN_RE = re.compile(r"[A-Za-z]{3}")
_SLUG_EXT_RE = re.compile(
    r"\.(?:mp4|m4v|mkv|webm|mov|avi|m3u8|mpd|ism|ts|mp3|m4a|flac|wav|ogg|jpg|jpeg|png|gif|webp|avif)$",
    re.IGNORECASE,
)


def slug_from_url(url: Optional[str]) -> str:
    """The human-readable last path segment of a URL, or ''.

    This is the naming source the operator's VDH smartnaming rules stand for:
    when no title survives, the URL's own slug usually is the title
    (https://…/videos/tight-teen-november-… -> "tight teen november …"). A
    machine token is not a slug, and three shapes measured in the live index
    prove it: cdn.gff.network/p/bFuoWCEReHoq… is 92 characters of base64 with
    no word boundary; xhcdn signs its paths so the last segment carries '='
    (key=…,end=…,data=…); and xhcdn's manifest template lands as
    "_TPL_.mp4.m3u8", a codec marker with a dot in the stem. So a word over 24
    characters, a segment carrying '=' or '%', a leftover '.' in the stem, or a
    slug with no run of three letters anywhere (a bare id like 8899512) is
    refused and the caller falls back to the itemId. What survives is a real
    name: imagecdn.clips4sale.com/…/prev_33768391.mp4 -> "prev 33768391", which
    is the whole fix for the 67 files that shared one impostor title."""
    tail = urlsplit(url or "").path.rsplit("/", 1)[-1]
    if not tail:
        return ""
    tail = unquote(tail)
    tail = _SLUG_EXT_RE.sub("", tail)
    tail = re.sub(r"[-_+]+", " ", tail)
    tail = re.sub(r"\s+", " ", tail).strip()
    if len(tail) < 6 or "=" in tail or "%" in tail or "." in tail:
        return ""
    words = [w for w in tail.split(" ") if w]
    if any(len(w) > 24 for w in words):
        return ""
    if not _SLUG_LETTER_RUN_RE.search(tail):
        return ""
    return tail[:90]


# Windows device names that are unreachable as a bare filename component
# (RT-011). An extensionless final name that is one of these is a file no
# cmd-core tool (certutil, type, copy) can open by name.
_RESERVED_STEMS = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)


def guess_extension(url: str) -> str:
    """Pre-download placeholder extension from the URL path — NOT the final
    authority (that's the observed content-type at confirm stage). A manifest
    URL names the playlist, not what lands on disk: m3u8/mpd downloads are
    delivered as a merged MP4, so they map to .mp4 rather than keeping the
    manifest suffix."""
    try:
        path = url.split("?", 1)[0].split("#", 1)[0]
        last = path.rsplit("/", 1)[-1]
        if "." in last:
            ext = last.rsplit(".", 1)[-1].lower()
            if re.fullmatch(r"[a-z0-9]{1,10}", ext):
                return MANIFEST_CONTAINER_EXT.get("." + ext, "." + ext)
    except Exception:
        pass
    return ""


# RT-SNIFFFRAG. ISO-BMFF top-level boxes that legally open a file when the writer
# starts at the payload instead of the header. Measured 2026-12-16: 9 of the 44
# unsniffable `complete` bodies open with `moof` at offset 4 — all nine are
# `video-jnb2-1.xx.fbcdn.net/o1/v/t2/f2/m…` fragments pulled off a Tor Project
# page (10,917–216,067 B, `bytesDone == bytesTotal` on every one, so the CDN
# served exactly these bytes and the hub fetched all of them). The sniffer only
# knew `ftyp` at offset 4, so real video bytes were typed `unknown` and `hub
# suspect` over-counted by nine rows. `styp`/`sidx`/`mdat` join `moof` as the
# same one-line class; only `moof` is proven on this corpus, and each member gets
# its own arm so an unproven one cannot drift silently.
FRAGMENT_BOX_TYPES = frozenset({b"moof", b"mdat", b"sidx", b"styp"})

# RT-SNIFFPAGE: the body that is not media at all. Measured 2026-12-16 over the
# live library: 6 `complete` rows open with an HTML doctype — `justthegays.tv`
# twice at 479,972 B (`item-1797239581856`, `item-1797239931711`, no extension
# at all), `ADULT PORN LINKS.onion` at 1,532,386 B, `Knaben Database.onion` at
# 95,307 B, and two torproject.org bodies (`Tor Browser` 53,521 B, `sicry-bridge
# selftest` 25,724 B). Six transfers the hub called finished, six webpages in a
# media library, and `landing_kind` had one word for them: `unknown`, the same
# word it uses for "I could not read this". A page is not unrecognised media, it
# is a different thing, and `.onion` is not a container.
#
# `<!doctype` is proven 6/6 on this corpus at offset 0 (three lowercase, three
# uppercase); `<html` is the canonical alternative and is unproven here, so it
# gets its own arm for the same reason `mdat` did — an unproven member must not
# drift silently. BOM and leading whitespace are stripped because a page may
# start with either and the hub would still have called it complete.
PAGE_SIGNATURES = (b"<!doctype", b"<html")
PAGE_BOM_AND_WS = b"\xef\xbb\xbf \t\r\n"
PAGE_CONTAINER = ".html"


def is_page_head(head: bytes) -> bool:
    """The 16-byte read's answer for a webpage, before anything reads the file."""
    low = head.lstrip(PAGE_BOM_AND_WS).lower()
    return any(low.startswith(sig) for sig in PAGE_SIGNATURES)


def sniff_container(path) -> str:
    """Container extension from the first bytes of a finished body, or "" when
    the signature is not one this hub delivers.

    Why this exists: guess_extension() reads the URL, and a signed CDN link can
    carry no suffix at all (measured 2026-12-14: cdn.gff.network/p/<86-char
    token>). Those downloads completed as extensionless files — correct bytes,
    and Windows opens none of them. Sniffing at rename time is the last point
    where the file is known to be final and the cost is one 16-byte read.
    """
    try:
        with open(path, "rb") as probe:
            # MPD may follow an XML declaration; keep the read bounded while
            # looking beyond the old 16-byte container-signature window.
            head = probe.read(512)
    except OSError:
        return ""
    if len(head) < 4:
        return ""
    if head[4:8] == b"ftyp":
        return ".mp4"
    if head[4:8] in FRAGMENT_BOX_TYPES:
        return ".mp4"                  # RT-SNIFFFRAG: a fragment, not a text page
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return ".mkv"                      # Matroska / WebM
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return ".avi"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp"
    if head[:4] == b"OggS":
        return ".ogg"
    if head[:4] == b"fLaC":
        return ".flac"
    if head[:3] == b"ID3":
        return ".mp3"
    if head[:2] == b"\xff\xfb" or head[:2] == b"\xff\xf3" or head[:2] == b"\xff\xf2":
        return ".mp3"
    if head[:4] == b"GIF8":
        return ".gif"
    if head[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if head[:5] in (b"#EXTM", b"#EXT-"):
        return ".m3u8"
    if re.search(br"<(?:[A-Za-z_][\w.-]*:)?MPD(?:\s|>)", head.lstrip(), re.IGNORECASE):
        return ".mpd"
    if head[:4] == b"%PDF":
        return ".pdf"
    if head[:4] == b"\x00\x00\x01\xba" or head[:4] == b"\x00\x00\x01\xb3":
        return ".mpg"
    if is_page_head(head):
        # RT-SNIFFPAGE: named, not unrecognised. Every consumer of this answer
        # wants a name it can act on: rename_part appends it, audit_names prints
        # it as `wouldBecome`, and landing_kind would otherwise call the body
        # `unknown` — which is the word for "unreadable", not for "not media".
        return PAGE_CONTAINER
    return ""


# ------------------------------------------------------------- landing kind
#
# RT-TINYCOMPLETE. `status='complete'` is a claim about the transfer, not about
# the file. Measured over the live library on 2026-12-16 (505 complete rows, all
# 505 present on disk, DB bytesDone == bytes on disk for every row; the same
# census taken four hours earlier over 483 rows gave the same shape, so the
# corpus is live and only its totals move):
#
#   sniff census   real container (mp4/mkv) 387 | .m3u8 55 | no signature 43 |
#                  image (gif/png/webp) 19 | 0 bytes 1
#   size census    1 row at exactly 0 B, 10 under 1 KB, 55 under 10 KB, 50 under
#                  100 KB, 63 under 1 MB, 326 at or over 1 MB
#
# So 55 rows — 10.9 % of everything the hub calls finished — landed an HLS
# *manifest*: the playlist text arrived, the segments never merged, and the row
# is green. Another 19 landed an image, 1 is empty (`Gay Gooning 576895548.php`,
# 0 bytes, from a scrape that handed over the wrong link), and 43 carry no
# signature the hub ever delivers (HTML error pages, `CON_`, hub self-tests).
# None of that is visible anywhere: `hub tail` printed a size and nothing else,
# and 137 of the 505 (27.1 %) are bodies a person would call a failed download.
#
# This is deliberately an *advisory marker on read*, not a status. A 35-byte GIF
# is a legitimately complete download of a 35-byte GIF, so demoting these to
# `failed` would be a lie of the opposite shape, and a status change would hand
# the retry sweep 137 rows the operator never asked about. The type-aware split is
# what keeps the marker honest: the same byte count is a stub inside an MP4
# header and a perfect answer inside a GIF.
IMAGE_CONTAINERS = frozenset({".jpg", ".gif", ".png", ".webp"})
MANIFEST_CONTAINER = ".m3u8"  # backwards-compatible singular alias
MANIFEST_CONTAINERS = frozenset({".m3u8", ".mpd"})
# A real container under this size is a body that stopped almost immediately.
# Distribution-justified, not taste: over the 387 bodies that sniff as a real
# container, 19 (4.9 %) sit under 100 KB and the median body is 7.9 MB, so the
# threshold sits two orders of magnitude below a typical pull and flags the tail
# and nothing else. 100 KB is also the size the operator's own screenshot
# complained about (`View and share playlists - JustTheGays (7).mp4`, 97.6 KB,
# reported complete).
STUB_BYTES = 100 * 1024

LANDING_MEDIA = "media"
LANDING_STUB = "media-stub"
LANDING_MANIFEST = "manifest"
LANDING_IMAGE = "image"
LANDING_EMPTY = "empty"
LANDING_PAGE = "page"
LANDING_UNKNOWN = "unknown"
# Everything the hub would want a second look at, i.e. every kind that is not a
# media container of plausible size. `""` (no file to speak about) is excluded:
# silence is not evidence.
SUSPECT_LANDINGS = frozenset({LANDING_STUB, LANDING_MANIFEST, LANDING_IMAGE,
                              LANDING_EMPTY, LANDING_PAGE, LANDING_UNKNOWN})


def landing_kind(path) -> str:
    """What actually landed at `path`, as one word — "" when there is nothing
    here to make a claim about (missing, unreadable, or no name).

    One `stat` plus the same 16-byte read `sniff_container` already does; the
    whole 505-row complete population cost 150 ms measured on the live library,
    and the tail asks for fifteen rows at a time — 4 ms measured.
    """
    try:
        size = path.stat().st_size
    except OSError:
        return ""
    if size == 0:
        return LANDING_EMPTY
    sniffed = sniff_container(path)
    if sniffed in MANIFEST_CONTAINERS:
        return LANDING_MANIFEST
    if sniffed == PAGE_CONTAINER:
        # Size is not the question for a page: the measured 25,724 B torproject
        # body and the 1,532,386 B onion index are the same failure — the lane
        # was asked for media and the site answered with a webpage.
        return LANDING_PAGE
    if sniffed in IMAGE_CONTAINERS:
        return LANDING_IMAGE
    if sniffed:
        return LANDING_MEDIA if size >= STUB_BYTES else LANDING_STUB
    return LANDING_UNKNOWN


class DiskManager:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)

    def _dir(self, subdir: Optional[str]) -> Path:
        """Placement directory for a relative downloadRoot (H3 §3a: the
        protocol forbids absolute roots, so this clamps — each segment goes
        through the filename sanitizer, separators are consumed by splitting,
        and a leading '/' or drive prefix is normalised away before either)."""
        if not subdir:
            return self.root
        # M-42: normalise before sanitising. A leading '/' or a drive prefix
        # used to yield empty segments, so '/x' landed in 'x' while the empty
        # segments disagreed about where 'x' went; normalising makes the two
        # spellings of the same relative root agree.
        cleaned = re.sub(r"^[A-Za-z]:", "", str(subdir).replace("\\", "/")).lstrip("/")
        segments = []
        for raw in cleaned.split("/"):
            seg = sanitize_filename(raw, fallback="")
            if seg:
                segments.append(seg)
        if not segments:
            return self.root
        target = self.root.joinpath(*segments)
        target.mkdir(parents=True, exist_ok=True)
        return target

    # ------------------------------------------------------------ naming

    def resolve_final_name(self, namingHint: Optional[str], url: str, itemId: str,
                           reserved: Optional[set] = None, subdir: Optional[str] = None) -> str:
        """Hub-resolved final name with collision semantics (H4):
        <name>.ext, <name>(2).ext, <name>(3).ext, ... first free counter.
        Treats both final and .part existence as taken, plus any names in the
        reserved set (enqueue-time uniqueness).
        Never returns an empty name."""
        ext = guess_extension(url)
        # SMARTNAMING-1/2: a junk hint (the <video> fallback text, or a retry
        # itemId echo) must not become the filename. Vet it here so the veto
        # applies to today's extension build as well as the patched one, then
        # fall through to the URL's own slug before falling to the itemId.
        fallback_base = sanitize_filename(itemId, "untitled")
        hint = (namingHint or "").strip()
        if hint and JUNK_HINT_RE.search(hint):
            hint = ""
        base_source = hint or slug_from_url(url)
        base = sanitize_filename(base_source, fallback=fallback_base)
        if not base:
            base = "untitled"
        existing = {p.name for p in self._dir(subdir).iterdir() if p.is_file()}
        if reserved:
            existing.update(reserved)
        low = base.lower()
        # A known hint suffix is a label, not a second container. Strip it once,
        # then use the URL's container; a manifest hint maps to its output
        # container, and a hint with no URL suffix still keeps its own suffix.
        stripped = next((suffix for suffix in KNOWN_NAME_SUFFIXES if low.endswith(suffix)), None)
        if stripped:
            base = base[: -len(stripped)]
            if stripped in MANIFEST_CONTAINER_EXT:
                ext = MANIFEST_CONTAINER_EXT[stripped]
            elif not ext:
                ext = stripped
        if ext:
            ext = MANIFEST_CONTAINER_EXT.get(ext, ext)
        if not ext and base.upper() in _RESERVED_STEMS:
            # RT-011: an extensionless stem that is a Windows device name lands
            # as a file no cmd-core tool can open. Append an underscore so it is
            # reachable. Extensionless only — CON.mp4 is an ordinary filename.
            base = base + "_"
        candidate = base + ext
        n = 1
        while candidate in existing or (candidate + ".part") in existing:
            n += 1
            candidate = f"{base} ({n}){ext}"
        return candidate

    # ------------------------------------------------------------ audit

    def audit_names(self, claimed: Iterable[str], limit: int = 10) -> dict:
        """What is sitting in the library root that the operator cannot use.

        RT-NAMEAUDIT. Three questions the hub can answer and no surface asked,
        measured over the live root on 2026-12-16 (1646 files, 29 subdirs):

        • `noExtension` — a file a `complete` row claims, with no suffix on its
          name. 53 distinct names, claimed by 61 rows, all of them complete,
          3.3–9.8 MB each, and the bytes are real (`ftypisom` → MP4). These are
          the residue of the exact bug `sniff_container` fixes: that fix acts at
          rename time, so it never repairs what already landed — every one of
          them has an mtime on or before 2026-12-14, the day it shipped, and
          there are none from 12-15 or 12-16. Windows cannot open them by name
          and a dedupe pass cannot type them.
        • `zeroByte` — 1 today (`Gay Gooning 576895548.php`, and a `.php` in a
          media root says a scrape handed over the wrong link).
        • `orphans` — files no hub row claims. `.json` is excluded as a
          deliberate companion, not a stray: the hub writes `<stem>.json`
          (disk.py:553) and the native host writes the same shape for browser
          downloads (host.js:590, and db.py:184 says a hub file without one is
          the anomaly). Unclaimed here means "not a hub download", which includes
          anything the extension saved — it is NOT a claim of trash.

        `.part` bodies and anything under a dot-directory (the segment lanes'
        `.<itemId>-segments` workspaces) are excluded: both are in-flight, not
        library contents.
        """
        claimed_set = {str(name) for name in claimed if name}
        limit = max(1, int(limit))
        no_extension, zero_byte, orphans = [], [], []
        scanned = 0
        for path in sorted(self.root.rglob("*")):
            if not path.is_file():
                continue
            if path.name.startswith(".") or path.suffix == ".part":
                continue
            if any(part.startswith(".") for part in path.relative_to(self.root).parts[:-1]):
                continue
            scanned += 1
            size = path.stat().st_size
            is_claimed = path.name in claimed_set
            if not path.suffix and is_claimed:
                sniffed = sniff_container(path)
                no_extension.append({
                    "name": path.name, "dir": str(path.parent), "bytes": size,
                    "sniff": sniffed,
                    "wouldBecome": (path.name + sniffed) if sniffed else None})
            if size == 0:
                zero_byte.append({"name": path.name, "dir": str(path.parent),
                                  "claimed": is_claimed})
            elif not is_claimed and path.suffix.lower() != ".json":
                orphans.append({"name": path.name, "dir": str(path.parent),
                                "bytes": size})
        return {
            "root": str(self.root),
            "scanned": scanned,
            "claimed": len(claimed_set),
            "noExtension": {
                "count": len(no_extension),
                "bytes": sum(row["bytes"] for row in no_extension),
                "unsniffable": sum(1 for row in no_extension
                                   if not row["sniff"]),
                "examples": no_extension[:limit],
            },
            "zeroByte": {"count": len(zero_byte), "examples": zero_byte[:limit]},
            "orphans": {
                "count": len(orphans),
                "bytes": sum(row["bytes"] for row in orphans),
                "examples": orphans[:limit],
            },
        }

    def repair_name(self, finalName: str, subdir: Optional[str] = None,
                    dry_run: bool = False) -> dict:
        """Give one landed file the extension its bytes already have.

        RT-NAMEFIX: the repair companion to `audit_names`, and deliberately
        per-item rather than per-folder — placement is `item_subdir()`'s (a job's
        downloadRoot with a `Tor` leaf for anything on an exit, jobs.py:97-111),
        the same two names can legitimately exist in two subdirs, and a sweep that
        globbed the root would rename files it does not own, including the 428
        clearnet saves the extension wrote there.

        Refuses rather than guesses, and every refusal names its reason:
        `missing` (the row's file is not on disk), `unknown-type` (sniff found no
        signature — 13 of the live 61, and an invented extension is worse than
        none), `target-exists` (never overwrite; a collision is a different file
        that got there first). An already-suffixed name is a `noop`, not a refusal.

        `dry_run` answers exactly the same verdicts, minus the rename, so the
        preview and the repair cannot disagree about what will happen — one
        decision site, which is the discipline `_http_error` (lane2_direct.py:45)
        exists to keep.
        """
        where = self._dir(subdir)
        path = where / finalName
        if path.is_dir():
            return {"ok": False, "reason": "missing", "from": finalName,
                    "note": "a directory wears the name"}
        if not path.exists():
            return {"ok": False, "reason": "missing", "from": finalName}
        size = path.stat().st_size
        if path.suffix:
            return {"ok": True, "noop": True, "renamed": False, "dir": str(where),
                    "from": finalName, "to": finalName, "sniff": path.suffix,
                    "bytes": size}
        sniffed = sniff_container(path)
        if not sniffed:
            return {"ok": False, "reason": "unknown-type", "from": finalName,
                    "bytes": size}
        target = where / (finalName + sniffed)
        if target.exists():
            return {"ok": False, "reason": "target-exists", "from": finalName,
                    "to": target.name, "bytes": size}
        if dry_run:
            return {"ok": True, "renamed": False, "dryRun": True, "dir": str(where),
                    "from": finalName, "to": target.name, "sniff": sniffed,
                    "bytes": size}
        try:
            path.rename(target)
        except OSError as error:
            return {"ok": False, "reason": "rename-failed", "from": finalName,
                    "to": target.name, "note": str(error)[:120]}
        return {"ok": True, "renamed": True, "dir": str(where),
                "from": finalName, "to": target.name, "sniff": sniffed,
                "bytes": target.stat().st_size}

    # ------------------------------------------------------------ .part

    def part_path(self, finalName: str, subdir: Optional[str] = None) -> Path:
        return self._dir(subdir) / (finalName + ".part")

    def final_path(self, finalName: str, subdir: Optional[str] = None) -> Path:
        return self._dir(subdir) / finalName

    def landing_for(self, item: dict) -> str:
        """RT-TINYCOMPLETE: what the body of a finished row really is, from the
        row alone — no job lookup, no directory scan.

        Resolution order is the cheap one: the directory the row's own `.part`
        lived in (504 of the live 507 complete rows carry a `partPath`, and it is
        placement-derived by construction), then the library root (the 3 rows that
        predate it, all three of which are sitting there). Anything else answers
        "" — the hub could glob the name out of 29 subdirectories, but a read
        endpoint that scans the tree on every poll is a worse trade than one row
        with no marker, and "I do not know" must stay visually distinct from
        "this is media".
        """
        name = item.get("finalName")
        if not name:
            return ""
        part = item.get("partPath")
        if part:
            try:
                path = Path(part).with_name(name)
            except OSError:
                path = None
            if path is not None and path.exists():
                return landing_kind(path)
        path = self.root / name
        if path.exists():
            return landing_kind(path)
        return ""

    @staticmethod
    def _mark_sparse(path: Path) -> None:
        """RT-015: make the .part sparse before it is written past EOF.

        Without the flag Windows keeps Valid Data Length at EOF and zero-fills
        the gap on every seek-write, allocating it for real — a chunk at index
        262144 costs 256 GiB on an NTFS volume that reports sparse support only
        once the file is marked. Best effort: an unwritable flag just means the
        old zero-fill behaviour."""
        if os.name != "nt":
            return
        try:
            subprocess.run(["fsutil", "sparse", "setflag", str(path)],
                           capture_output=True, timeout=10, check=False,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except Exception:
            pass

    def write_chunk(self, finalName: str, index: int, data: bytes, subdir: Optional[str] = None) -> int:
        """Write the chunk at its offset. Returns the byte offset after the
        chunk. Idempotent for the same (index, data) — overwrite.
        Uses r+b/w+b (never ab). Truncation happens in complete_item."""
        path = self.part_path(finalName, subdir)
        offset = index * CHUNK_SIZE
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
            self._mark_sparse(path)
        with open(path, "r+b") as f:
            f.seek(offset)
            f.write(data)
        return offset + len(data)

    def part_bytes(self, finalName: str, subdir: Optional[str] = None) -> int:
        p = self.part_path(finalName, subdir)
        return p.stat().st_size if p.exists() else 0

    def resume_ack(self, finalName: str, total_chunks: int, subdir: Optional[str] = None) -> int:
        """Presence-based ack: a chunk is acked only when its last byte is
        actually on disk. The size-only walk could not see a hole behind the
        tail and acked past it; here a hole stops the walk (M-16)."""
        path = self.part_path(finalName, subdir)
        if not path.exists():
            return 0
        size = path.stat().st_size
        acked = 0
        with open(path, "rb") as fh:
            for index in range(total_chunks):
                chunk_offset = index * CHUNK_SIZE
                if chunk_offset >= size:
                    break
                chunk_end = min(chunk_offset + CHUNK_SIZE, size)
                fh.seek(chunk_end - 1)
                if fh.read(1):
                    acked = chunk_end
                else:
                    # A hole: nothing past it is acked, whatever the size says.
                    break
        return min(acked, size)

    def rename_part(self, finalName: str, bytes_total: int = 0, subdir: Optional[str] = None) -> Path:
        """On complete: .part → final. Truncates to bytes_total if provided.
        Raises if .part is missing. Returns the final path."""
        part = self.part_path(finalName, subdir)
        if not part.exists():
            raise FileNotFoundError(f".part file missing: {part}")
        # Truncate to the expected total size (handles out-of-order writes).
        # M-44: a client-supplied total that is smaller than what is on disk
        # silently cuts the file; refuse the cut instead of trusting it.
        if bytes_total > 0:
            on_disk = part.stat().st_size
            if bytes_total < on_disk:
                raise ValueError(
                    f"rename_part: bytes_total {bytes_total} < on-disk {on_disk}; refusing to truncate")
            if bytes_total > on_disk:
                with open(part, "r+b") as f:
                    f.truncate(bytes_total)
        final = self.final_path(finalName, subdir)
        if not final.suffix:
            # An extensionless URL produced an extensionless file. Give it the
            # container its own bytes prove, so the result is openable; an
            # unknown signature stays extensionless rather than guessing.
            sniffed = sniff_container(part)
            if sniffed:
                final = final.with_name(final.name + sniffed)
        if final.exists():
            final = self._next_free(final.stem, final.suffix, subdir)
        part.rename(final)
        return final

    def _next_free(self, stem: str, suffix: str, subdir: Optional[str] = None) -> Path:
        base = self._dir(subdir)
        i = 2
        while (base / f"{stem} ({i}){suffix}").exists():
            i += 1
        return base / f"{stem} ({i}){suffix}"

    def delete_part(self, finalName: str, subdir: Optional[str] = None) -> None:
        p = self.part_path(finalName, subdir)
        if p.exists():
            p.unlink()

    def sweep_orphan_parts(self, keep_names: set, retain_names: Optional[set] = None) -> dict:
        """Startup sweep: a *.part whose stem no live item row claims is
        wreckage from a crashed run — delete it. keep_names (in-flight items)
        are never touched; retain_names (failed items kept for one restart
        window) are listed but left alone."""
        deleted, retained = [], []
        for path in self.root.rglob("*.part"):
            if not path.is_file():
                continue
            if path.stem in keep_names:
                continue
            # M-15: yt-dlp's own partials nest (.part.part, .part-FragN.part)
            # and their stems never equal a finalName, so stem equality never
            # described in-flight work of that shape. A part named
            # <claimed>.part<anything> is that item's work: keep it. Leftover
            # partials of finished items are unclaimed and stay swept.
            if any(path.name.startswith(claimed + ".part") for claimed in keep_names):
                continue
            if retain_names and path.stem in retain_names:
                retained.append(str(path))
                continue
            try:
                path.unlink()
                deleted.append(str(path))
            except OSError:
                retained.append(str(path))
        return {"deleted": deleted, "retained": retained}

    def sweep_orphan_segment_dirs(self, keep_ids: set, root: Optional[Path] = None) -> dict:
        """Startup sweep of the segment lane's workspaces — RT-SEGORPHAN.

        A segment pull works in a hidden directory next to its `.part`
        (`.<itemId>-segments`, named by widepipe_segments.fetch), so it is a
        DIRECTORY of .m4s/.mp4 pieces and the `.part` sweep above cannot see it.
        Both owners delete it — fetch() rmtree's on SegmentError and lane3 has
        its own rmtree on each exit path — which means thirteen call sites have
        to remember, and the table shows they do not all: measured 2026-12-16 on
        the live root, 4 rows in status `expired` still owned
        `.item-…-segments` directories holding 205 MB of segments, and `expired`
        is terminal because the minted URL is what died — those bytes can never
        be re-fetched, so they are not resumable, they are litter.

        keep_ids is the set of itemIds in a non-terminal state, exactly like the
        `.part` sweep's keep_names: an in-flight pull's workspace is never
        touched, and a directory whose item row is gone entirely is litter too.
        Returns the removed paths, the kept paths and the bytes reclaimed, so
        the boot line can quote a number instead of a promise.
        """
        removed, kept, size = [], [], 0
        base = Path(root) if root else self.root
        keep = {str(i) for i in (keep_ids or set())}
        for path in sorted(base.rglob(f".*{SEGMENT_DIR_SUFFIX}")):
            if not path.is_dir():
                continue
            item_id = path.name[1:] if path.name.startswith(".") else path.name
            if item_id.endswith(SEGMENT_DIR_SUFFIX):
                item_id = item_id[: -len(SEGMENT_DIR_SUFFIX)]
            if item_id in keep:
                kept.append(str(path))
                continue
            try:
                size += sum(f.stat().st_size for f in path.rglob("*") if f.is_file())
            except OSError:
                pass
            shutil.rmtree(path, ignore_errors=True)
            if not path.exists():
                removed.append(str(path))
            else:
                kept.append(str(path))  # locked by something; report, do not lie
        return {"removed": removed, "kept": kept, "bytes": size}

    def atomic_swap_part2(self, finalName: str, part2: Path, subdir: Optional[str] = None) -> Path:
        """Atomic swap .part2 → .part (never blind append)."""
        part = self.part_path(finalName, subdir)
        if part2.exists():
            part2.replace(part)
        return part

    # ------------------------------------------------------------ hash

    def sha256_file(self, path: Path) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return "sha256:" + h.hexdigest()


    def write_metadata(self, metadata: Optional[dict], final_path: Path) -> Optional[Path]:
        """Write the sidecar for a finished file, in the native host's shape.

        The hub fetches the bytes itself, so nothing downstream knows the title,
        the page or the site; without this the library holds an opaque blob and
        the scraped record dies with the browser. ``.metadata/<stem>.json`` keeps
        it next to the file and out of the media name space.
        """
        if not metadata or not isinstance(metadata, dict):
            return None
        meta_dir = final_path.parent / ".metadata"
        try:
            meta_dir.mkdir(parents=True, exist_ok=True)
            record = dict(metadata)
            record["savedPath"] = str(final_path)
            record["savedAt"] = datetime.now(timezone.utc).isoformat()
            sidecar = meta_dir / (final_path.stem + ".json")
            sidecar.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding="utf-8")
            return sidecar
        except OSError:
            return None
