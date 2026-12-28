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
    SKIPPED = "skipped"


class ErrorClass(str, Enum):
    AUTH_WALL = "auth-wall"
    EXPIRED_URL = "expired-url"
    BLOCKED_CORS = "blocked-cors"
    RATE_LIMITED = "rate-limited"
    HUB_OFFLINE = "hub-offline"
    # RT-PROXYDOWN: the hop between the hub and the origin died. "hub-offline"
    # was doing double duty and losing the distinction that changes the fix:
    # origin-unreachable means the URL or the host, exit-unreachable means Tor.
    # Measured 2026-12-14/15 on the live db: the row that ended the last 336 MB
    # pull read errorClass=engine-failed with
    # errorCode="segment fetch: ConnectionError: SOCKSHTTPSConnectionPool(...)
    # ... General SOCKS server failure", and its six siblings on the same minute
    # read hub-offline/ConnectionError - seven rows, no word about the exit.
    PROXY_DOWN = "proxy-down"
    # RT-4XX: two words that did not exist because nothing in this list fits
    # them, and reusing a wrong one is what produced the 14 rows measured below.
    NOT_FOUND = "not-found"
    BAD_REQUEST = "bad-request"
    ENGINE_FAILED = "engine-failed"
    ENGINE_MISSING = "engine-missing"
    SIGNING_EXPIRED = "signing-expired"
    HUB_INTERNAL = "hub-internal"
    DISK_FULL = "disk-full"
    TAB_CLOSED = "tab-closed"
    # RT-NOTAFILE: the URL named a page, not a file. Measured on the live db:
    # 7 rows carried auth-wall/"not-a-file: markup body under a media URL
    # (session-gated host? retry from the page tab)" for URLs that were pages
    # by construction — .../inc/nativelive15.html, justthegays.tv/embed/<slug>
    # (4 rows, one page and its three retries), a namecoin .onion fetched at
    # its root, and /playlists. Telling those a cookie would help sent the
    # operator to a wall that was never there; the lane's own page/stream split
    # already knew, 200 lines earlier. Not a dead link: the URL can become a
    # file once the scraper resolves it, so the row stays retryable.
    NOT_A_FILE = "not-a-file"


# A dead proxy layer arrives wrapped in requests' own ConnectionError, so the
# only witness is the text PySocks/urllib3 wrote. The hints are deliberately
# phrasings, not the word "proxy": SOCKS names the library at both ends of the
# tunnel (SOCKSHTTPSConnectionPool, "General SOCKS server failure"), requests
# wraps a dead exit as ProxyError("Cannot connect to proxy."), PySocks complains
# about a "proxy scheme" it does not know, and an HTTP proxy refusing CONNECT
# says "tunnel connection failed". Bare "proxy" was rejected as a hint because
# the same string is assembled with the hostname in it - a host called
# proxy.gff.network that fails to resolve would have been renamed to proxy-down,
# which is the wrong door to send the operator to. A resolver or origin failure
# ("[Errno 11004] getaddrinfo failed", "Connection reset by peer") matches none
# of these and stays hub-offline: fail in the safe direction.
PROXY_FAILURE_HINTS = ("socks", "proxyerror", "cannot connect to proxy",
                       "proxy scheme", "proxy refused", "tunnel connection failed")

# RT-CIRCUITDROP: a circuit that dies MID-STREAM says nothing about the proxy and
# everything about the hop. Measured 2026-12-15T23:49:46Z on the live db: four
# concurrent widepipe pulls of `cdn.gff.network/p/bFuoW...` — running 11.1, 15.1,
# 19.1 and 19.2 minutes, holding 42.2 MB, 83.9 MB, 90.6 MB and 116.4 MB — all
# failed in the SAME SECOND with `Connection aborted` / `Connection broken` around
# `ConnectionResetError(10054, 'An existing connection was forcibly closed by the
# remote host')`. Four independent streams, one instant, one host: the shared path
# went, not four origins. None of those strings contains a PROXY_FAILURE_HINTS
# phrase, so all four were filed `hub-offline` ("the hub could not reach the
# origin") — and hub-offline counts toward lane demotion, so one hop-death demotes
# the lane that carried it. These hints therefore only widen the verdict when the
# pull was actually proxied (`proxied=True`); on the home line the same words stay
# hub-offline, because a clearnet origin resetting a socket IS the origin.
MIDSTREAM_RESET_HINTS = ("connectionreseterror", "forcibly closed by the remote host",
                         "connection aborted", "connection broken",
                         # RT-NAMETIMEOUT: the same hop dies by STALL as well as by
                         # reset, and a stall often arrives with no message at all -
                         # measured item-e59903f7… carried the bare code
                         # "ReadTimeout" with errorClass hub-offline ("the hub could
                         # not reach the origin") while three widepipe rows that
                         # stalled on the same CDN family in the same window were
                         # filed proxy-down, because their code happened to contain
                         # the word "socks". One event, two words, two doors. The
                         # timeout words join the GATED list, not PROXY_FAILURE_HINTS:
                         # a stall on the home line is still the origin's or the
                         # hub's, exactly like a reset there.
                         "readtimeout", "readtimeouterror", "connecttimeout", "timed out")


def names_proxy_failure(error, *, proxied: bool = False) -> bool:
    """Did the hop between us and the origin die, rather than the origin?

    Takes an exception or an already-built error code, because the two lanes
    meet the fact at different moments: lane2 has the live exception, the
    segment lane has only the code string its caller got handed. Substring on
    the lowercased text - the wrapping classes change between urllib3 versions
    and the words do not.

    `proxied` is the RT-CIRCUITDROP gate: pass True only when the pull rode a
    named hop, so a mid-stream reset can be blamed on the hop. Default False
    keeps every pre-existing call site answering exactly what it answered before.
    """
    if error is None:
        return False
    # str() of the exception is the message; an exception that carries no
    # message is still named by its class, which is what urllib3 leaves behind
    # for some PySocks failures.
    # RT-NAMETIMEOUT: scan the message AND the class name. An exception that
    # arrives with an empty message (requests' ReadTimeout does, when urllib3
    # built it from a bare socket timeout) used to be described only by
    # `type(error).__name__`, and a class name matches none of the hints - so
    # the emptiest, most obviously transport-shaped failure was the one this
    # gate could not see. A string code from the segment lane gains the word
    # "str", which matches no hint and moves no existing verdict.
    name = getattr(error, "__name__", None) or type(error).__name__
    low = f"{str(error)} {name}".lower()
    if any(hint in low for hint in PROXY_FAILURE_HINTS):
        return True
    return proxied and any(hint in low for hint in MIDSTREAM_RESET_HINTS)


# RT-4XX (measured 2026-12-14 on the live db): 14 rows carried
# errorClass='hub-offline' - "the hub could not reach the origin" - while their
# own errorCode was a plain HTTP status: http-403 x5, http-410 x4, http-400 x3,
# http-404 x2. A status is an ANSWER; the origin reached us and said something
# specific, and the two words send the operator in opposite directions - one
# needs Tor or the hub back up, the other needs a new link or a page that is
# gone. 410 was already fixed by name (RT-EXPIRED, 634 rows); this is the rest
# of that table. It lives here, not in a lane, because each of the two media
# lanes had grown its own 4xx classifier and they had already drifted once -
# widepipe was filing a 410 manifest as `engine-failed`, which sent the
# operator hunting for a missing mp4decrypt on a host whose engine is switched
# off in config. Only statuses with a row behind them are listed; an unmapped
# 4xx falls through to bad-request rather than to a guessed name.
HTTP_ERROR_CLASSES = {
    400: ErrorClass.BAD_REQUEST,
    401: ErrorClass.AUTH_WALL,
    403: ErrorClass.AUTH_WALL,
    404: ErrorClass.NOT_FOUND,
    407: ErrorClass.AUTH_WALL,
    409: ErrorClass.BAD_REQUEST,
    410: ErrorClass.EXPIRED_URL,
    412: ErrorClass.BAD_REQUEST,
    415: ErrorClass.BAD_REQUEST,
    416: ErrorClass.BAD_REQUEST,
    429: ErrorClass.RATE_LIMITED,
    451: ErrorClass.AUTH_WALL,
}


def http_error_class(status):
    """The ErrorClass for an HTTP status a lane actually received.

    Order is deliberate: a mapped status keeps its named class; anything else
    in 4xx is the origin refusing our request shape (bad-request), not a
    missing network; 5xx is the origin or its CDN unable to serve right now,
    which IS hub-offline and stays there because it is retryable; and a status
    that is not a number at all means no response arrived, the only case where
    the word hub-offline is actually true.
    """
    try:
        code = int(status)
    except (TypeError, ValueError):
        return ErrorClass.HUB_OFFLINE.value
    named = HTTP_ERROR_CLASSES.get(code)
    if named is not None:
        return named.value
    if 400 <= code < 500:
        return ErrorClass.BAD_REQUEST.value
    return ErrorClass.HUB_OFFLINE.value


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
    # Scoped records accompany the legacy map; the DB stores them in the same
    # sealed cookie envelope rather than exposing them in plaintext metadata.
    cookieRecords: Optional[list[dict[str, Any]]] = Field(default=None, max_length=128)
    metadata: Optional[dict[str, Any]] = Field(default=None, max_length=64)
    headers: Optional[dict[str, str]] = Field(default=None, max_length=32)
    proxy: Optional[str] = None  # per-item Tor exit ("host:port" or socks5:// URL); ABL_HUB_SOCKS_PROXY is the fallback
    laneTag: Lane = Lane.SERVER_SAFE
    ttlEstimate: Optional[int] = None
    priority: int = 50
    pageUrl: Optional[str] = None
    # RT-LINEAGE: which row this one is a retry of. A console retry enqueues a
    # NEW row (retry_item re-arms in place; the console button clones), so without
    # this the ancestor lives only inside the `retry-<parent>-<ts>` id string.
    # NULL means first-generation, or a sender that never said.
    parentItem: Optional[str] = None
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
