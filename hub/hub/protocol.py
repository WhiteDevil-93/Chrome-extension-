"""Wire-contract schemas — ENQUEUE / STATUS / chunks / commands / ledger.

Wire format per hub-design.md §H3. Every schema here is byte-exact against
the design doc; deviations are flagged in the response, never silently.
"""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + "Z"


class ItemState(str, Enum):
    QUEUED = "queued"
    CONNECTING = "connecting"
    DOWNLOADING = "downloading"
    PAUSED = "paused"
    RESUMING = "resuming"
    COMPLETE = "complete"
    FAILED = "failed"
    EXPIRED = "expired"
    CANCELLED = "cancelled"


class ErrorClass(str, Enum):
    AUTH_WALL = "auth-wall"
    EXPIRED_URL = "expired-url"
    BLOCKED_CORS = "blocked-cors"
    RATE_LIMITED = "rate-limited"
    HUB_OFFLINE = "hub-offline"
    ENGINE_FAILED = "engine-failed"
    ENGINE_MISSING = "engine-missing"
    SIGNING_EXPIRED = "signing-expired"
    HUB_INTERNAL = "hub-internal"
    DISK_FULL = "disk-full"
    TAB_CLOSED = "tab-closed"


class Lane(str, Enum):
    PAGE_TAPPED = "page-tapped"
    SERVER_SAFE = "server-safe"
    ADVANCED = "advanced"
    WIDEPIPE = "widepipe"


# RT-LANEFACT: the worker classes and the rows speak different dialects —
# `type(lane).__name__` ("Lane2Direct") versus Lane.SERVER_SAFE ("server-safe").
# Both are legitimate where they live, and the seam between them had no name, so
# nothing mapped one to the other. Measured 2026-12-14 on the live db: 60
# Lane3Widepipe successes for cdn.gff.network in lane_outcomes and ZERO rows on
# that host carrying lane='widepipe', because the row keeps whatever the
# dispatcher intended and escalation re-dispatches without telling it.
LANE_LABELS = {
    "Lane1Page": Lane.PAGE_TAPPED.value,
    "Lane2Direct": Lane.SERVER_SAFE.value,
    "Lane3Advanced": Lane.ADVANCED.value,
    "Lane3Widepipe": Lane.WIDEPIPE.value,
}


def lane_label(class_name) -> str:
    """The row-facing name for a worker class; an unknown name passes through.

    Pass-through rather than KeyError, because a lane added to hub/lanes must not
    crash the worker for want of a table entry — it loses the alias, not the run.
    """
    return LANE_LABELS.get(class_name, class_name or "")


class LedgerStage(str, Enum):
    SCANNED = "scanned"
    CANDIDATES = "candidates"
    POST_FILTER = "postFilter"
    QUEUED = "queued"
    DISPATCHED = "dispatched"
    COMPLETE = "complete"
    FAILED = "failed"
    TAB_CLOSED = "tab-closed"
    HUB_ACCEPTED = "hub-accepted"
    HUB_WRITING = "hub-writing"
    HUB_COMPLETE = "hub-complete"
    HUB_FAILED = "hub-failed"


# ---------------------------------------------------------------- ENQUEUE


class ItemInput(BaseModel):
    """One item inside an ENQUEUE payload — H3 §3a."""

    itemId: str
    url: str
    urls: Optional[list[str]] = None
    namingHint: Optional[str] = None
    referer: Optional[str] = None
    # M-116: these dicts ride the wire, get persisted, and become headers. An
    # unbounded dict is an unbounded header block and an unbounded row; the
    # ceilings are above every real client and below a weaponised enqueue.
    cookies: Optional[dict[str, Any]] = Field(default=None, max_length=64)
    metadata: Optional[dict[str, Any]] = Field(default=None, max_length=64)
    headers: Optional[dict[str, str]] = Field(default=None, max_length=32)
    proxy: Optional[str] = None  # per-item Tor exit ("host:port" or socks5:// URL); ABL_HUB_SOCKS_PROXY is the fallback
    laneTag: Lane = Lane.SERVER_SAFE
    ttlEstimate: Optional[int] = None
    priority: int = 50
    pageUrl: Optional[str] = None
    totalBytes: Optional[int] = None  # advisory; null when unknown


class EnqueuePayload(BaseModel):
    """ENQUEUE — H3 §3a."""

    jobId: str
    items: list[ItemInput] = Field(min_length=1)
    downloadRoot: Optional[str] = None  # relative, never absolute
    enqueuedAt: Optional[str] = None
    source: str = "extension"


# ---------------------------------------------------------------- STATUS


class StatusPayload(BaseModel):
    """STATUS — H3 §3b. seq is GLOBAL monotonic for the wire."""

    jobId: str
    itemId: str
    state: ItemState
    bytesDone: int = 0
    bytesTotal: Optional[int] = None
    etaSec: Optional[int] = None
    errorClass: Optional[ErrorClass] = None
    errorCode: Optional[str] = None
    retryAttempt: int = 0
    seq: Optional[int] = None
    finalName: Optional[str] = None
    checksum: Optional[str] = None
    finalPath: Optional[str] = None  # absolute path where the hub placed the file (H4 placement; null = hub root)
    ts: str = Field(default_factory=utc_now_iso)


# ---------------------------------------------------------------- chunks


class ChunkResumeRequest(BaseModel):
    type: str = "CHUNK_RESUME"
    itemId: str


class ChunkResumeAck(BaseModel):
    type: str = "CHUNK_RESUME_ACK"
    itemId: str
    bytesWritten: int


# ---------------------------------------------------------------- commands


class CommandPayload(BaseModel):
    """Commands — H3 §3e. `complete` is a hub-side completion signal
    (deviation, flagged — not in the design's list)."""

    # M-115: the verbs are the contract; a free string reached the 400 at
    # app.py only after parsing. The Literal is the same refusal one layer
    # earlier, with the schema naming what it accepts.
    # `retry` joins the five because there was no way to re-arm a terminal row:
    # 79 of 148 `failed` rows in the live DB were `hub-offline` — a live URL
    # behind a dead hub — and `resume` answers 409 item-terminal for them.
    type: Literal["pause", "resume", "cancel", "reprioritize", "complete", "retry"]
    jobId: Optional[str] = None
    itemId: Optional[str] = None
    priority: Optional[int] = None


# ---------------------------------------------------------------- presentation


class NextPayload(BaseModel):
    """NEXT — the presentation dispense (RT-PRESENT).

    A scraper stores page URLs; the hub cannot open them itself, so it hands a
    bounded batch to whichever browser can mint them and marks them presented.
    The batch size is the whole point: 178 URLs on a page must not become 178
    windows, so a browser that finishes three asks for three more. `browser`
    routes by name — tor takes the .onion names, chrome takes the rest — and
    the reply carries the remaining wait so the caller can show a backlog."""

    type: str = "NEXT"
    limit: int = Field(default=3, ge=1, le=8)
    browser: Optional[str] = None  # "tor"/"onion" or "chrome"/"clearnet"; null = no filter


# ---------------------------------------------------------------- ledger


class LedgerEvent(BaseModel):
    """Ledger event — H3 §3f / H7."""

    ledgerId: str
    jobId: str
    itemId: str
    stage: LedgerStage
    ts: str = Field(default_factory=utc_now_iso)
    laneTag: Optional[Lane] = None
    queueDepth: Optional[int] = None
    backpressure: Optional[int] = None
    diskLagMs: Optional[int] = None
    detail: Optional[dict[str, Any]] = None


# ---------------------------------------------------------------- misc


class ErrorBody(BaseModel):
    error: str
    code: Optional[str] = None


class HealthBody(BaseModel):
    status: str
    version: str
    uptime: float
    port: int
