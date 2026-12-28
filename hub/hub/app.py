"""FastAPI app factory — CORS validated-preflight, origin validation,
rate-limit, routes.

Design doc: hub-design.md §H4 + §H6 + §H7.
Deviations flagged in the phase report.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import errno
import json
import os
import re
import secrets
import threading
import time
import urllib.parse
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import fastapi
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse

from . import (
    __version__,
    bootlog,
    desktop_worker,
    egress,
    lane_memory,
    resource_reserve,
    sites,
)
from .auth import AuthManager
from .db import HubDB
from .disk import DiskManager
from .hostnames import host_of, normalize_host
from .jobs import JobManager
from .lanes import Lane1Page, Lane2Direct, Lane3Advanced, Lane3Widepipe
from .lanes.lane2_direct import DEAD_LINK_ERROR, ESCALATE_MANIFEST, _proxies_for, path_is_media, probe_url
from .lanes.widepipe_segments import looks_like_manifest
from .protocol import (
    ChunkResumeRequest,
    CommandPayload,
    EnqueuePayload,
    ErrorClass,
    ItemInput,
    ItemState,
    LedgerEvent,
    NextPayload,
    lane_label,
    utc_now_iso,
)
from .telemetry import Telemetry

# RT-EXPIRED: the two ways a lane can report "this signed URL is gone" — the
# plain lane's 410 and the segment lane's expired signing key. Both file the
# row as `expired` rather than `failed`, and neither counts against the lane in
# the per-host ledger.
DEAD_LINK_ERRORS = (DEAD_LINK_ERROR, ErrorClass.SIGNING_EXPIRED)
# RT-REMINT: how many times one item may be re-armed with a freshly minted signed
# link before the row is filed dead. One, deliberately: a second dead link is
# evidence the page cannot mint a working token either, and without a ceiling a
# 266 MB file could be re-pulled forever by a mint that never lands.
REMINT_ATTEMPTS = 1

# 4 MiB: the extension sends 1 MiB chunks, so anything past this is a wrong client
# and not a big file. Without a cap request.body() buffers whatever it is given.
MAX_CHUNK_BYTES = 4 * 1024 * 1024
MAX_CHUNK_INDEX = 262_144  # RT-015: index * 1 MiB = 256 GiB ceiling
MAX_JSON_BODY_BYTES = 4 * 1024 * 1024


class JsonBodyTooLarge(ValueError):
    """The JSON body crossed its byte ceiling before validation."""


async def _read_json_body(request: Request) -> bytes:
    """Read at most MAX_JSON_BODY_BYTES, including chunked request bodies."""
    declared = request.headers.get("content-length")
    if declared:
        try:
            length = int(declared)
        except ValueError:
            length = 0  # malformed length is not evidence of a large body
        if length > MAX_JSON_BODY_BYTES:
            raise JsonBodyTooLarge("json body too large")
    data = bytearray()
    async for piece in request.stream():
        data.extend(piece)
        if len(data) > MAX_JSON_BODY_BYTES:
            raise JsonBodyTooLarge("json body too large")
    return bytes(data)


def _json_route_error(error: Exception, code: str) -> JSONResponse:
    too_large = isinstance(error, JsonBodyTooLarge)
    return JSONResponse(
        status_code=413 if too_large else 400,
        content=error_body("bad-request", code),
        headers={"Connection": "close"} if too_large else None,
    )

# Parity plan Phase 3: the port-chunk routes are deprecated — merged downloads
# land as staged parts and merge on disk in the fetch lanes. The routes and
# their readers stay for older clients; every success on them carries this
# header so a straggler client is visible in the wire, not guessed at.
_CHUNK_DEPRECATED_HEADERS = {"Deprecation": "true"}

# Item statuses that are terminal (RT-010): a pause/resume against one is a
# conflict (409), not a no-op and not a 404 — the item exists, it is just done.
_TERMINAL_ITEM_STATUSES = frozenset(
    s.value for s in (ItemState.COMPLETE, ItemState.FAILED,
                      ItemState.EXPIRED, ItemState.CANCELLED, ItemState.SKIPPED)
)


START_TIME = time.time()
# X1: a per-process id so clients can tell a hub restart from a same-port
# impostor without timing the uptime field.
INSTANCE_ID = secrets.token_hex(6)
# RT-BUILDTAG: START_TIME in the same string dialect as items.created_at
# (protocol.utc_now_iso: "%Y-%m-%dT%H:%M:%SZ"), because `created_at >= boot` is a
# string comparison and only works if both sides speak UTC in the same shape.
BOOT_AT = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(START_TIME)) + "Z"


def error_body(error: str, code: Optional[str] = None) -> dict:
    return {"error": error, "code": code}


def _redact_url(value) -> str:
    """M-64: worker stdout is a log surface. A signed CDN query in it is a
    credential at rest, so the query never leaves the process."""
    return re.sub(r"\?[^\s\"']+", "?[REDACTED-QUERY]", str(value if value is not None else ""))


def _max_workers_from_env(default: int = 4) -> int:
    """Pool width for the pump, from ABL_HUB_MAX_WORKERS.

    RT-WIDENESS (operator experiment, 2026-12-14): "try 2 then 4" could only be
    answered by editing source, because the width was a literal. It matters
    more than it looks: a minted link dies on http-410 while it WAITS, not
    while it downloads, so the width sets how long the last item in a batch
    sits before its fetch starts (roughly rank/width x mean service time).
    Two is luffy's ceiling and the gentlest face to a CDN; four is what the
    deployed db has run on. Garbage falls back to `default`, and the value is
    clamped to 1..8 — the ration is one consumer box, not a farm.
    """
    raw = os.environ.get("ABL_HUB_MAX_WORKERS")
    if raw is None or str(raw).strip() == "":
        return default
    try:
        width = int(str(raw).strip())
    except (TypeError, ValueError):
        return default
    return max(1, min(8, width))


def _dispatch_ids(queued, futures, width, per_pass_cap):
    """RT-PUMPCAP: the ids this pass may claim, in the pump's own priority order.

    M-40 bounded the PASS, not the POOL: `MAX_SUBMITS_PER_PASS = MAX_WORKERS * 2`
    capped how much one pass could hand over, so with width 4 and a queue of a
    hundred rows a pass claimed 8 and up to 4 of them waited inside the executor's
    own FIFO. That queue is not the pump's queue: it is sorted by submission time,
    so a `reprioritize` or a minted link racing an http-410 cannot reorder an item
    that has already been handed over, and the pump's sort silently stops being
    the authority once it is. The cap that owns the ordering is live in-flight
    against width; per-pass is only the backstop.

    `futures` still holds completed futures until the pump reaps them after this
    loop, so in-flight is counted, not inferred from the map's length.
    """
    inflight = sum(1 for future in futures.values() if not future.done())
    chosen = []
    for item in queued:
        if item.get("itemId") in futures:
            continue
        if inflight + len(chosen) >= width or len(chosen) >= per_pass_cap:
            break
        chosen.append(item)
    return chosen


def _disk_error_code(error: OSError) -> str:
    if error.errno in (errno.ENAMETOOLONG, errno.EINVAL):
        return "name-too-long"
    return "disk-error"


def _network_fresh_url(item, lane2):
    metadata = item.get("metadata") or {}
    if metadata.get("delegatePreviousStatus") != "expired":
        return str(item.get("url") or "")
    refreshed = lane2._attach_fresh_url(
        item, str(item.get("url") or ""), _proxies_for(item),
        {"error": DEAD_LINK_ERROR})
    fresh = str(refreshed.get("freshUrl") or "")
    if fresh:
        return fresh
    page = str(item.get("pageUrl") or item.get("referer") or "").strip()
    return page or str(item.get("url") or "")


def choose_lane(item: dict, *, lane2, lane3_advanced, lane3_widepipe, db=None,
                network_only=False):
    """Pure dispatch: DRM candidates only to widepipe; normal only to lane 2.

    A `widepipe` item never falls back to lane 2 — its URL is a manifest, not a
    file. The advanced lane keeps its own tag and its availability gate.

    With a db, the host's lane ledger can promote: an untagged item whose host
    has repeatedly failed the plain lane routes to the advanced lane when that
    lane is available AND has either proven itself on this host or still has
    probe items left (RT-PROBE). The widepipe rule and the explicit advanced tag
    are structural and stay untouched — the ledger is a hint over the default
    order, never an override of it.
    """
    if network_only:
        return lane3_advanced if lane3_advanced.available() else lane2
    lane = item.get("lane")
    if lane == "widepipe":
        return lane3_widepipe
    if looks_like_manifest(item.get("url") or "") and lane != "advanced":
        # Phase 3: a manifest is stream units, not a file — the segment lane
        # owns it disk-direct whether or not a CENC engine is configured.
        return lane3_widepipe
    if (lane != "advanced" and item.get("url")
            and not path_is_media(item.get("url") or "")
            and (item.get("url") == item.get("pageUrl")
                 or "/watch/" in item.get("url") or item.get("url").endswith("/playlists"))
            and lane3_advanced.available()):
        # A page URL is not a media file. Let yt-dlp extract the stream instead
        # of sending it to the direct lane's regex-only page scraper.
        return lane3_advanced
    if db is not None:
        host = host_of(item.get("url"))
        if host and lane != "advanced":
            memory = lane_memory.fresh_memory(db.lane_outcomes(host))
            direct = memory.get("Lane2Direct") or {}
            advanced = memory.get("Lane3Advanced") or {}
            # RT-PROBE: the old gate read as "never send an item to the advanced
            # lane unless the advanced lane has already finished one here", and
            # the advanced lane only ran when a caller tagged the item or the
            # demotion fired. Measured 2026-12-14 on the live ledger: 29 rows
            # over 27 hosts, ZERO of them Lane3Advanced, while yt-dlp is present
            # on this machine and cdn.gff.network sat at fail=153 >= the
            # threshold. The rule could not fire, so the learned bypass was
            # decorative. The gate now reads "proven, or not yet disqualified":
            # an untried lane gets up to DEMOTE_AFTER items to prove itself, a
            # lane that spends them without a success goes back to sleep for the
            # rest of the TTL, and the plain lane's demotion is cleared by the
            # promoted lane finishing an item (RT-PROBE, worker + reset_lane_fail)
            # so a demotion can end. Bounded cost: three items per host.
            advanced_ok, advanced_fail = lane_memory.counts(advanced)
            advanced_worthwhile = (advanced_ok > 0
                                   or advanced_fail < lane_memory.DEMOTE_AFTER)
            if (lane_memory.counts(direct)[1] >= lane_memory.DEMOTE_AFTER
                    and lane3_advanced.available()
                    and advanced_worthwhile):
                return lane3_advanced
    if lane == "advanced" and lane3_advanced.available():
        return lane3_advanced
    return lane2


def make_app(
    *,
    config: dict,
    db: HubDB,
    disk: DiskManager,
    telemetry: Telemetry,
    auth: AuthManager,
    lane1: Optional[Lane1Page] = None,
    lane2: Optional[Lane2Direct] = None,
    lane3: Optional[Lane3Advanced] = None,
    lane3_widepipe: Optional[Lane3Widepipe] = None,
    on_shutdown=None,
    persist_config=None,
) -> FastAPI:
    """Builds the FastAPI app. config is the loaded config.json dict;
    auth/db/disk/telemetry are constructed by the caller."""

    # RT-RETAIN: the retention policy the operator can actually set, reported on
    # /health. Built per request through the same resolver boot_server uses — the
    # number is read from config, never hard-coded, and a test that changes
    # config["retention_days"] changes what the hub says without a restart.
    def retention_policy():
        cfg = config or {}
        return {"days": HubDB.retention_days(cfg.get("retention_days")),
                "prunedOnlyAtBoot": True,
                "keepFailedParts": bool(cfg.get("keep_failed_parts", False))}

    # Created before the app so the lifespan handler can stop the worker pool
    # cleanly. Without this the daemon thread keeps touching a closed DB during
    # test teardown and the interpreter dies with an access violation.
    worker_stop = threading.Event()
    worker_handle = {}
    # M-40: concurrent SSE streams the hub will hold open.
    MAX_EVENT_STREAMS = 8
    open_event_streams = 0

    # RT-008: the SSE stream authenticates with a short-lived single-use ticket
    # instead of the bearer token in the URL. A ticket is minted by an
    # authenticated POST /events-ticket, handed to EventSource as ?ticket=, and
    # consumed on first use. ?token= keeps working as a deprecated fallback so
    # an old client is not cut off; the ticket is the path that keeps the
    # credential out of URLs, logs and history.
    EVENT_TICKET_TTL_SEC = 15.0
    EVENT_TICKET_MAX = 64
    _tickets: dict = {}
    _tickets_lock = threading.Lock()
    deprecated_event_token_uses = 0
    _compat_lock = threading.Lock()

    def _note_deprecated_event_token() -> None:
        nonlocal deprecated_event_token_uses
        with _compat_lock:
            deprecated_event_token_uses += 1

    def _deprecated_event_token_count() -> int:
        with _compat_lock:
            return deprecated_event_token_uses

    def _prune_tickets(now: float) -> None:
        # Caller holds _tickets_lock. Drop expired entries; if still over the
        # cap, drop the soonest-to-expire until under it.
        expired = [t for t, exp in _tickets.items() if exp <= now]
        for t in expired:
            _tickets.pop(t, None)
        while len(_tickets) >= EVENT_TICKET_MAX:
            oldest = min(_tickets, key=_tickets.get)
            _tickets.pop(oldest, None)

    def _mint_ticket() -> str:
        ticket = secrets.token_urlsafe(16)  # 128 bits
        now = time.time()
        with _tickets_lock:
            _prune_tickets(now)
            _tickets[ticket] = now + EVENT_TICKET_TTL_SEC
        return ticket

    def _consume_ticket(ticket: str) -> bool:
        # Single use: a ticket validates once, then is gone. Atomic under the
        # lock so two concurrent streams cannot both spend it.
        if not ticket:
            return False
        now = time.time()
        with _tickets_lock:
            exp = _tickets.pop(ticket, None)
        return exp is not None and exp > now

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        # GP P4: a terminal row is trusted only while its bytes agree with
        # disk. Re-check every complete receipt at startup; stale ones go back
        # to the queue named, so a deleted or tampered file retries instead of
        # hiding behind a terminal row.
        try:
            invalidated = jobs.invalidate_stale_receipts()
            if invalidated:
                print(f"hub: invalidated {len(invalidated)} stale receipt(s): "
                      f"{', '.join(str(i) for i in invalidated[:5])}")
        except Exception as error:  # a sweep must never block boot
            print(f"hub: receipt sweep failed: {error}")
        yield
        worker_stop.set()
        thread = worker_handle.get("thread")
        if thread is not None:
            thread.join(timeout=5)
        # M-38: the throttled seq watermark lands here, once, on the way out.
        telemetry.flush_seq()

    # FastAPI grew an OpenTelemetry hook in 0.164 whose log bridge calls its own
    # `_logs.get_logger` with three positional args against a one-arg function, so
    # every request 500s. Nothing here consumes OTel spans; switch the log bridge
    # off where the flag exists and leave older releases alone.
    fastapi_args = {"title": "Ablierated Download Hub", "version": __version__, "lifespan": lifespan}
    try:
        fastapi_version = tuple(int(part) for part in fastapi.__version__.split(".")[:2])
    except ValueError:
        fastapi_version = (0, 0)
    if fastapi_version >= (0, 164):
        fastapi_args["telemetry"] = {"logs": False}
    app = FastAPI(**fastapi_args)
    app.state.worker_stop = worker_stop
    # M-150: exposed so the shutdown test can join the pool thread the way a
    # quit does, instead of only watching the event flag.
    app.state.worker_handle = worker_handle
    # RT-008 test seam: the SSE ticket store, so a test can age an entry instead
    # of waiting out the TTL. Not used by the routes.
    app.state.event_tickets = _tickets
    jobs = JobManager(db, disk, telemetry)
    # RT-ATTEMPT test seam: the same JobManager the routes use, so a test can ask
    # the hub where a row's file lives (item_subdir) instead of re-deriving the
    # proxy→subdir rule and drifting from it.
    app.state.jobs = jobs
    port = config.get("port", 18789)

    # RT-014: the hub only ever answers a loopback name. Loopback binding stops
    # a remote host, but a rebinding page resolves its own domain to 127.0.0.1
    # and the browser sends that domain in Host — so without this the socket is
    # reachable from any page. `testserver` is the TestClient.
    ALLOWED_HOSTNAMES = {"127.0.0.1", "localhost", "::1", "testserver"}

    def _hostname(host_header: str) -> str:
        h = host_header.strip()
        if h.startswith("["):
            return h[1:h.index("]")] if "]" in h else h
        # One colon is host:port; several is a bare IPv6 literal.
        return h.rsplit(":", 1)[0] if h.count(":") == 1 else h

    @app.middleware("http")
    async def host_middleware(request: Request, call_next):
        host = request.headers.get("host")
        # A caller with no Host at all is HTTP/1.0-shaped; the token still gates it.
        if host and _hostname(host).lower() not in ALLOWED_HOSTNAMES:
            return JSONResponse(status_code=403, content=error_body("unauthorized", "bad-host"))
        return await call_next(request)

    # CORS middleware: echo the request's exact Origin on every response.
    # Preflight is handled by the OPTIONS route below; this covers actual requests.
    @app.middleware("http")
    async def cors_middleware(request: Request, call_next):
        response = await call_next(request)
        origin = request.headers.get("origin")
        if origin and auth.check_origin(origin):
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
            if "Access-Control-Allow-Headers" not in response.headers:
                response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
        return response

    # ---------------------------------------------------------------- helpers

    def _check_origin(request: Request) -> Optional[JSONResponse]:
        """The Origin half of auth, split out so the ticket lane — which has no
        bearer token to check — still refuses a foreign page."""
        origin = request.headers.get("origin")
        if origin and not auth.check_origin(origin):
            return JSONResponse(status_code=403, content=error_body("unauthorized", "bad-origin"))
        return None

    def _check_auth(request: Request) -> Optional[JSONResponse]:
        """Returns an error response, or None if authorized.

        The token is the credential; Origin is checked only when the browser
        actually sends one. A cross-site GET fetch — /health, and EventSource
        on /events — carries no Origin header at all (verified against a real
        extension service worker), so requiring one made every GET lane
        unreachable from a browser. A present-but-foreign Origin is still
        rejected. The front-runner guard that needs an Origin lives on /pair,
        which the client calls with POST because browsers do send Origin on
        cross-site POSTs.
        """
        origin_err = _check_origin(request)
        if origin_err:
            return origin_err
        auth_header = request.headers.get("authorization")
        used_deprecated_query_token = False
        # EventSource cannot set headers, so the SSE stream authenticates with
        # ?token= instead. The header always wins when both are present.
        # M-08: the query-string lane is the SSE lane's necessity, not a hub-wide
        # option — a token in a URL lands in proxy logs, Referers and browser
        # history. Every other route takes the token from the header only.
        if not auth_header and request.url.path == "/events":
            query_token = request.query_params.get("token")
            if query_token:
                auth_header = f"Bearer {query_token}"
                used_deprecated_query_token = True
        if not auth.check_token(auth_header):
            return JSONResponse(status_code=403, content=error_body("unauthorized", "bad-token"))
        if used_deprecated_query_token:
            _note_deprecated_event_token()
        return None

    def _error_response(status: int, error: str, code: Optional[str] = None) -> JSONResponse:
        return JSONResponse(status_code=status, content=error_body(error, code))

    # ---------------------------------------------------------------- CORS preflight

    @app.options("/{path:path}")
    async def preflight(path: str, request: Request):
        origin = request.headers.get("origin")
        headers = {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Max-Age": "600",
        }
        if auth.check_origin(origin):
            headers["Access-Control-Allow-Origin"] = origin
        return JSONResponse(status_code=200, content={}, headers=headers)

    # ---------------------------------------------------------------- health

    @app.get("/health")
    async def health(request: Request):
        err = _check_auth(request)
        if err:
            return err
        return JSONResponse(
            status_code=200,
            content={
                "status": "ok",
                "version": __version__,
                "uptime": round(time.time() - START_TIME, 1),
                "port": port,
                "instance": INSTANCE_ID,
                "deprecatedEventTokenUses": _deprecated_event_token_count(),
                # RT-POSTURE: "am I pulling hidden?" was answerable only from
                # config.json plus trust in the boot path, because boot_server
                # prints the answer once to whatever console launched the hub.
                # This is the hub's DEFAULT for the next item; a sender that names
                # a proxy on the item still overrides it (lane2 `_proxies_for`).
                "egress": egress.posture(),
                "retention": retention_policy(),
                # RT-BOOTLOG: the shape of the captured boot log, not the lines.
                # Rebuilt per request from live module state — the falsifier for
                # hard-coding is bootlog.freeze() flipping this to frozen:true.
                "bootlog": bootlog.posture(),
            },
        )

    # ---------------------------------------------------------------- pair

    @app.post("/pair")
    async def pair(request: Request):
        origin = request.headers.get("origin")
        if not auth.is_chrome_extension_origin(origin):
            return _error_response(403, "unauthorized", "bad-origin")
        if not auth.allow_pair():
            return _error_response(429, "rate-limited", "pair-rate-limited")
        nonce = request.query_params.get("nonce")
        if not auth.check_nonce(nonce):
            # The nonce is the ONLY pairing credential, single-use for every
            # caller, and only a *successful* handshake burns it: a typo leaves
            # the operator's displayed value valid (M-151 — rotating on every
            # failed attempt was a one-typo lockout). Origin is a self-asserted
            # header any local process can set, and the extension id is public,
            # so a paired origin still needs the nonce to re-pair (89961e2).
            # M-09: the nonce is not echoed back. A bad nonce is the
            # operator's to fix — the tray tooltip carries the current one —
            # not a retry token for whoever asked.
            return _error_response(403, "unauthorized", "bad-nonce")
        auth.record_paired_origin(origin)
        config["paired_origin"] = auth.paired_origin
        # The cumulative set survives the restart; paired_origin stays as the
        # legacy single-value field for old configs and readers.
        config["paired_origins"] = sorted(auth.paired_origins)
        config["nonce"] = auth.current_nonce()
        if persist_config:
            persist_config(config)
        return JSONResponse(
            status_code=200,
            content={"token": auth.token, "port": port, "instance": INSTANCE_ID},
        )

    # ---------------------------------------------------------------- link peek

    @app.get("/link-peek")
    async def link_peek(request: Request):
        """Read-only: which configured targets claim this URL.

        No job and no ledger row is created, so a double invocation is
        indistinguishable from one — the panel previews before committing.
        """
        err = _check_auth(request)
        if err:
            return err
        url = request.query_params.get("url") or ""
        host = host_of(url)
        targets = []
        configured = config.get("targets") or {}
        for name, entry in configured.items():
            target_host = entry.get("host") if isinstance(entry, dict) else entry
            if host and normalize_host(str(target_host or "")) == host:
                targets.append({"name": name, "host": target_host})
        return JSONResponse(status_code=200,
                            content={"url": url, "host": host, "targets": targets})

    @app.get("/lane-stats")
    async def lane_stats(request: Request):
        """Read-only: what the host's lane ledger has learned, one host at a
        time. Expired records are dropped and the shape matches the hint the
        dispatcher uses, so the caller sees exactly what the hub will do next.
        No ledger row is created — a read is indistinguishable from no read."""
        err = _check_auth(request)
        if err:
            return err
        host = normalize_host(request.query_params.get("host"))
        if not host:
            return _error_response(400, "bad-request", "host required")
        memory = lane_memory.fresh_memory(jobs.db.lane_outcomes(host))
        # RT-LANESTATE: `lanes` stays the dispatcher's own shape (the console and
        # `hub lanes` both read it, and the extension does not touch this route),
        # so the reading is added beside it rather than folded into it. `rule` is
        # here because the state word is meaningless without the threshold: 153
        # fails says nothing until you know three is the demotion mark.
        # RT-LANECOUNT adds `trail`: `lanes` is the CHARGE ledger, `trail` is what
        # ran. A lane whose every death belonged to the hop reads 0ok/0fail in one
        # and 15 tries in the other, and both statements are true.
        return JSONResponse(status_code=200,
                            content={"host": host,
                                     "lanes": memory,
                                     "states": {name: lane_memory.lane_state(record)
                                                for name, record in memory.items()},
                                     "trail": jobs.db.lane_trail(host),
                                     "demotedOnly": lane_memory.demoted_only(memory),
                                     "rule": {"demoteAfter": lane_memory.DEMOTE_AFTER,
                                              "ttlDays": lane_memory.MEMORY_TTL_SEC // 86400}})

    @app.post("/lane-reset")
    async def lane_reset(request: Request):
        """Expire one lane's demotion for one host by hand — RT-LANERESET.

        Body `{"host": "...", "lane": "Lane3Advanced" (optional, defaults to the
        plain lane)}`; answer `{"host","lane","cleared","defaulted","before","after",
        "rule"}`.

        Why the verb exists: `fail` can only be cleared by a run (RT-PROBE), and the
        run that would clear it is gated on the promotion rule
        `ok > 0 or fail < DEMOTE_AFTER` (RT-LANEDOOR) — so a lane demoted by failures
        the CURRENT build would not have counted is stuck behind its own punishment.
        RT-EXPIRED and RT-LANEBLAME stopped dead links and hub-side deaths feeding the
        counter, but the running hub's ledger was written by whatever built it that
        day, and a busy host's `ts` refreshes forever so the seven-day TTL never ages
        the record out. This is the hand-brake release: it clears `fail` and keeps
        `ok`, `status` and `ts`, which is exactly the contract
        `db.reset_lane_fail` already had and no surface could reach.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            body = await request.json()
        except (ValueError, TypeError):
            return _error_response(400, "bad-request", "lane-reset-body")
        if not isinstance(body, dict):
            return _error_response(400, "bad-request", "lane-reset-body")
        host = normalize_host(body.get("host"))
        if not host:
            return _error_response(400, "bad-request", "host required")
        named = str(body.get("lane") or "").strip()
        lane = named or lane_memory.PLAIN_LANE
        # Read before and after rather than trusting the boolean: the operator's
        # question is "what did that just cost me", and `ok`/`status` are the answer.
        before = jobs.db.lane_outcomes(host).get(lane)
        cleared = jobs.db.reset_lane_fail(host, lane)
        after = jobs.db.lane_outcomes(host).get(lane)
        return JSONResponse(status_code=200,
                            content={"host": host, "lane": lane,
                                     "cleared": bool(cleared),
                                     "defaulted": not named,
                                     "before": before, "after": after,
                                     "rule": {"demoteAfter": lane_memory.DEMOTE_AFTER,
                                              "ttlDays": lane_memory.MEMORY_TTL_SEC // 86400}})

    @app.get("/api/lanes")
    async def lanes_ledger(request: Request):
        """Read-only: the whole lane ledger in one answer — RT-LANESCENSUS.

        `/lane-stats` is one host per request, which is the dispatcher's shape,
        not a person's. This returns the ledger most-recently-active hosts first
        with the same per-host fields `/lane-stats` gives, plus a census of the
        state words over the records actually returned. `allHosts` and
        `truncated` are here because a list that stops must say it stopped: the
        table held 31 records over 28 hosts when this was written, and the old
        answer to "what has the hub learned?" was whatever `hub tail` happened to
        mention. Expired records are dropped per host by the same
        `lane_memory.fresh_memory` the dispatcher reads, so a host whose every
        record aged out disappears here exactly as it disappears there.
        """
        err = _check_auth(request)
        if err:
            return err
        raw = request.query_params.get("limit")
        try:
            hosts = int(raw) if raw else 50
        except (TypeError, ValueError):
            return _error_response(400, "bad-request", "limit must be a number")
        if hosts < 1:
            return _error_response(400, "bad-request", "limit must be at least 1")
        rows, all_hosts = jobs.db.lane_ledger(hosts)
        grouped: dict = {}
        for host, lane, ok, fail, status, ts in rows:
            grouped.setdefault(host, {})[lane] = {"ok": ok, "fail": fail,
                                                  "status": status, "ts": ts}
        entries = []
        census: dict = {}
        for host, raw_memory in grouped.items():
            memory = lane_memory.fresh_memory(raw_memory)
            if not memory:
                continue
            states = {name: lane_memory.lane_state(record)
                      for name, record in memory.items()}
            for state in states.values():
                census[state] = census.get(state, 0) + 1
            entries.append({"host": host, "lanes": memory, "states": states,
                            "demotedOnly": lane_memory.demoted_only(memory)})
        return JSONResponse(status_code=200,
                            content={"hosts": len(entries),
                                     "allHosts": all_hosts,
                                     "records": sum(len(entry["lanes"])
                                                    for entry in entries),
                                     "census": census,
                                     "truncated": all_hosts > len(entries),
                                     "entries": entries,
                                     "rule": {"demoteAfter": lane_memory.DEMOTE_AFTER,
                                              "ttlDays": lane_memory.MEMORY_TTL_SEC
                                              // 86400},
                                     "generatedAt": utc_now_iso()})

    @app.get("/api/throughput")
    async def api_throughput(request: Request):
        """Read-only: what each host actually delivered — RT-THRUHIST.

        `/health` carries a five-second in-memory rate, which answers "right now"
        and nothing else; after a slow batch the question is per-host and in the
        past. The answer is computed from the rows the worker already timed
        (`bytesDone` over `durationMs`, V19), so the honest shape of the answer
        includes how few rows carry a clock — `timedRows` beside `windowRows` —
        because an average with no denominator is how a 114-row subset gets read
        as a 650-row claim. RT-THRUALL adds the attempt trail as a second
        sample (`tryRows`/`timedTryRows`): a pull that died has its clock on the
        row but not its bytes, so its rate exists only in `attempts`, and the
        two medians are reported side by side rather than merged.
        """
        err = _check_auth(request)
        if err:
            return err
        params = request.query_params
        try:
            window = int(params.get("window") or 1500)
            limit = int(params.get("limit") or 8)
        except (TypeError, ValueError):
            return _error_response(400, "bad-request",
                                   "window and limit must be numbers")
        if window < 1 or limit < 1:
            return _error_response(400, "bad-request",
                                   "window and limit must be at least 1")
        return JSONResponse(status_code=200, content=jobs.db.host_throughput(
            window=window, limit_hosts=limit,
            host=(params.get("host") or None)))
    @app.get("/api/probe")
    def api_probe(request: Request):
        """Read-only: what one URL does, from the hub's own exit - RT-PROBE.

        Deliberately SYNC: FastAPI runs a non-async handler on the threadpool,
        and this handler holds a socket for up to `timeoutSec`. An async def
        here would block the event loop for the whole wait and stall the
        browser's chunk POSTs behind a probe - the one way a read-only verb can
        still cost a download.
        """
        err = _check_auth(request)
        if err:
            return err
        params = request.query_params
        url = (params.get("url") or "").strip()
        if not url:
            return _error_response(400, "bad-request", "url-required")
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            return _error_response(400, "bad-request", "url-unsupported")
        try:
            timeout = int(params.get("timeoutSec") or 20)
        except (TypeError, ValueError):
            return _error_response(400, "bad-request",
                                   "timeoutSec must be a number")
        if timeout < 1 or timeout > 120:
            return _error_response(400, "bad-request",
                                   "timeoutSec must be 1-120")
        return JSONResponse(status_code=200, content=probe_url(
            url, referer=(params.get("referer") or None), timeout=timeout))


    @app.get("/pages")
    async def pages(request: Request):
        """Read-only: payloads per scraped page. RT-PAGES — the tab-level view
        `hosts` cannot give, because a CDN host is not a page."""
        err = _check_auth(request)
        if err:
            return err
        raw = request.query_params.get("limit")
        try:
            limit = int(raw) if raw else 20
        except (TypeError, ValueError):
            return _error_response(400, "bad-request", "limit must be a number")
        # RT-PAGESBAD: `?order=dead` asks the other question — which tab lost the
        # most, not which tab was biggest. Anything else is the default order, so
        # a typo cannot 500 and cannot silently mean something else.
        order = (request.query_params.get("order") or "payloads").strip()
        return JSONResponse(status_code=200,
                            content=jobs.db.page_rollup(limit=limit, order=order))

    @app.get("/attempts")
    async def attempts(request: Request):
        """Read-only: every recorded try for one item, oldest first (RT-ATTEMPT).

        The item row keeps a retryAttempt counter and no other trace of its own
        past, which is why this exists. No itemId is a 400; an itemId the hub has
        never tried returns an empty list — "no try recorded yet" is a fact, not
        an error, and a hub upgraded mid-queue legitimately has zero rows for the
        items it enqueued before the upgrade.
        """
        err = _check_auth(request)
        if err:
            return err
        item_id = request.query_params.get("itemId")
        if not item_id:
            return _error_response(400, "bad-request", "itemId required")
        return JSONResponse(status_code=200,
                            content={"itemId": item_id,
                                     "attempts": jobs.db.list_attempts(item_id),
                                     # RT-LINEAGE: the chain this row belongs to,
                                     # oldest first. A console retry is a NEW row,
                                     # so earlier generations' tries live on OTHER
                                     # itemIds and this is the only way this card
                                     # can say so.
                                     "lineage": jobs.db.lineage(item_id)})

    @app.get("/item")
    async def api_item(request: Request):
        """Read-only: one stored row, for `hub replay` (RT-REPLAY).

        Why a route and not /items/state: that endpoint answers the extension's
        reconcile lane in the event shape, and the event shape has no route, no
        request stamp and no pageUrl -- the three fields the replay card exists to
        show. Why an explicit field list and not the row dict: /api/jobs shipped
        four fields the console reads and did not answer (RT-API), so a new route
        states its universe here rather than three commits later.
        """
        err = _check_auth(request)
        if err:
            return err
        item_id = request.query_params.get("itemId")
        if not item_id:
            return _error_response(400, "bad-request", "itemId required")
        item = jobs.db.get_item(item_id)
        if not item:
            return _error_response(404, "not-found", "item-unknown")
        return JSONResponse(status_code=200, content={
            "itemId": item.get("itemId"),
            "jobId": item.get("jobId"),
            "url": item.get("url"),
            "status": item.get("status"),
            "lane": item.get("lane"),
            # The stamped facts. NULL means the hub never recorded it -- a row that
            # predates the stamp -- which is not a claim of "home line" or "no referer".
            "route": item.get("route"),
            # get_item already decodes the JSON column, so this answers an object.
            # cookies/headers are absent on purpose: they are the sealed input, and
            # a replay card that printed them would put the session jar on stdout.
            "request": item.get("request"),
            "proxy": item.get("proxy"),
            "referer": item.get("referer"),
            "pageUrl": item.get("pageUrl"),
            "errorClass": item.get("errorClass"),
            "errorCode": item.get("errorCode"),
            "retryAttempt": int(item.get("retryAttempt") or 0),
            "bytesDone": int(item.get("bytesDone") or 0),
            "bytesTotal": item.get("bytesTotal"),
            "finalName": item.get("finalName"),
            "output": item.get("output"),
            "checksum": item.get("checksum"),
            "engine": item.get("engine"),
            "createdAt": item.get("created_at"),
            "updatedAt": item.get("updated_at"),
            # RT-DURATION: run time, not queue time. NULL means the row predates
            # the column, which is not a claim that it took no time.
            "startedAt": item.get("startedAt"),
            "durationMs": item.get("durationMs"),
        })

    # ---------------------------------------------------------------- enqueue

    @app.post("/enqueue")
    async def enqueue(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            body = json.loads(raw)
            payload = EnqueuePayload.model_validate(body)
        except Exception as error:
            return _json_route_error(error, "enqueue-invalid")

        # RT-DISPENSE: a deferred enqueue stages the row `paused` so the pool
        # waits for a browser-minted link; the poller releases it with /remint.
        job, created = jobs.enqueue(
            payload,
            initialStatus="paused"
            if isinstance(body, dict) and body.get("deferred") else "queued")
        # RT-PULLVIA: `partPath` joins the answer because it is the only field on this
        # response that says WHERE the bytes will land. `jobs._subdir_for` decides the
        # folder at enqueue (a proxied item goes beneath the root in `Tor/`), and a
        # client that did not ask could only repeat the rule from memory — which is how
        # `hub pull` came to print "into the library root" for rows the same build was
        # putting in Tor\ (RT-PROXYCOL made the routing true; this makes the answer
        # checkable). The hub reports, the shell repeats; no second opinion.
        rows = [{"itemId": it["itemId"], "finalName": it["finalName"],
                 "status": it["status"], "partPath": it.get("partPath")}
                for it in jobs.db.list_items(payload.jobId)]
        return JSONResponse(
            status_code=200,
            content={"jobId": payload.jobId, "status": "accepted",
                     "duplicate": not created, "items": rows},
        )

    # ---------------------------------------------------------------- plans
    # A plan is a named batch of targets. Stage expands it into one job per
    # target with the items created paused — reviewable, zero bandwidth. Release
    # flips them to queued and the worker pool picks them up like any other
    # item. Progress is aggregated from the items on read; there is no separate
    # bookkeeping thread to keep honest.

    def _plan_job_ids(plan: dict) -> list:
        try:
            ids = json.loads(plan.get("job_ids_json") or "[]")
        except (TypeError, ValueError):
            return []
        return [str(j) for j in ids] if isinstance(ids, list) else []

    def _plan_counts(plan: dict) -> dict:
        counts = {"total": 0, "paused": 0, "queued": 0, "active": 0,
                  "complete": 0, "failed": 0, "stopped": 0,
                  "bytesDone": 0, "bytesTotal": 0}
        job_ids = _plan_job_ids(plan)
        for job_id in job_ids:
            for item in jobs.db.list_items(job_id):
                status = item.get("status") or ""
                counts["total"] += 1
                if status == "paused":
                    counts["paused"] += 1
                elif status == "queued":
                    counts["queued"] += 1
                elif status in ("connecting", "downloading", "resuming"):
                    counts["active"] += 1
                elif status == "complete":
                    counts["complete"] += 1
                elif status == "failed":
                    counts["failed"] += 1
                else:
                    counts["stopped"] += 1
                counts["bytesDone"] += int(item.get("bytesDone") or 0)
                counts["bytesTotal"] += int(item.get("bytesTotal") or 0)
        if not job_ids:
            # RT-PLANCOUNT: a plan that was never staged has no items to count,
            # which the card then printed as `0 targets` while its pasted URLs
            # sat untouched in targets_json — a cancelled draft looked empty
            # when it was merely untouched. Before staging, the paste count IS
            # the target count; after staging, the items tell the truth.
            try:
                counts["total"] = len(json.loads(plan.get("targets_json") or "[]"))
            except (TypeError, ValueError):
                counts["total"] = 0
        return counts

    def _plan_dto(plan: dict) -> dict:
        def _loads(value):
            try:
                return json.loads(value or "[]")
            except (TypeError, ValueError):
                return []
        return {
            "planId": plan["planId"],
            "name": plan["name"],
            "status": plan["status"],
            "targets": _loads(plan.get("targets_json")),
            "jobIds": _loads(plan.get("job_ids_json")),
            "createdAt": plan.get("created_at"),
            "updatedAt": plan.get("updated_at"),
            "counts": _plan_counts(plan),
        }

    # ------------------------------------------------- site catalog + discovery
    # The ready sites and their parameters come from hub/sites.py, which wraps
    # the premade adapters in scripts/mass_gif_pull.py. A site plan runs the
    # adapter off the event loop and stores what it found as rich targets:
    # staging keeps the naming hint, referer, page URL and metadata the
    # adapter carried, so downloads name and authenticate themselves.

    _SITE_DISCOVERY_TIMEOUT = 240

    def _auto_plan_name(site_id: str, params: dict) -> str:
        info = sites.SITE_INFO.get(site_id, {})
        detail = ""
        for key in ("search", "seeds", "slugs"):
            values = params.get(key) or []
            if values:
                detail = f" · {str(values[0])[:40]}"
                break
        quality = str(params.get("quality") or "original")
        suffix = f" · {quality}" if quality != "original" else ""
        return f"{info.get('name', site_id)} — {params.get('limit', '?')} items{suffix}"[:120]

    def _plan_target(item: dict) -> dict:
        target = {
            "url": str(item.get("url") or ""),
            "namingHint": item.get("namingHint"),
            "referer": item.get("referer"),
            "pageUrl": item.get("pageUrl"),
            "metadata": item.get("metadata") or {},
        }
        return {k: v for k, v in target.items() if v not in (None, "", {})}

    @app.get("/sites")
    async def list_sites(request: Request):
        err = _check_auth(request)
        if err:
            return err
        return JSONResponse(content={"sites": sites.catalog(), "surveyed": sites.surveyed()})

    @app.post("/plans/site")
    async def create_site_plan(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            body = json.loads(await _read_json_body(request))
        except Exception as error:
            return _json_route_error(error, "plan-invalid-body")
        site_id = str(body.get("site") or "").strip()
        try:
            params = sites.validate_params(site_id, body.get("params"))
        except ValueError as error:
            return _error_response(400, "bad-request", str(error)[:200])
        try:
            discovered = await asyncio.wait_for(
                asyncio.to_thread(sites.discover, site_id, params),
                timeout=_SITE_DISCOVERY_TIMEOUT,
            )
        except asyncio.TimeoutError:
            return _error_response(504, "discovery-slow",
                                   f"{site_id}: nothing within {_SITE_DISCOVERY_TIMEOUT}s; lower the limit or retry")
        except Exception as error:
            return _error_response(502, "discovery-failed", str(error)[:300])
        targets = [_plan_target(item) for item in discovered if item.get("url")]
        if not targets:
            return _error_response(422, "nothing-discovered",
                                   "the adapter found no items for these parameters")
        name = str(body.get("name") or "").strip()[:120] or _auto_plan_name(site_id, params)
        plan_id = f"plan-{secrets.token_hex(6)}"
        if not jobs.db.create_plan({
            "planId": plan_id,
            "name": name,
            "status": "draft",
            "targets_json": json.dumps(targets),
        }):
            return _error_response(409, "conflict", "plan-exists")
        return JSONResponse(status_code=201, content={
            "plan": _plan_dto(jobs.db.get_plan(plan_id)),
            "discovered": len(targets),
        })

    @app.get("/plans")
    async def list_plans(request: Request):
        err = _check_auth(request)
        if err:
            return err
        return JSONResponse(content={"plans": [_plan_dto(p) for p in jobs.db.list_plans()]})

    @app.get("/plans/{planId}")
    async def get_plan(planId: str, request: Request):
        err = _check_auth(request)
        if err:
            return err
        plan = jobs.db.get_plan(planId)
        if not plan:
            return _error_response(404, "not-found", "plan-not-found")
        return JSONResponse(content={"plan": _plan_dto(plan)})

    @app.post("/plans")
    async def create_plan(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            body = json.loads(await _read_json_body(request))
        except Exception as error:
            return _json_route_error(error, "plan-invalid-body")
        name = str(body.get("name") or "").strip()[:120]
        raw = body.get("targets")
        if not name or not isinstance(raw, list) or not raw:
            return _error_response(400, "bad-request", "plan-needs-name-and-targets")
        targets = []
        seen = set()
        for entry in raw:
            url = entry.strip() if isinstance(entry, str) else (
                str(entry.get("url") or "").strip() if isinstance(entry, dict) else "")
            if not url or not re.match(r"^https?://", url, re.IGNORECASE) or url in seen:
                continue
            seen.add(url)
            targets.append({"url": url})
        if not targets:
            return _error_response(400, "bad-request", "plan-needs-an-http-url")
        if len(targets) > 500:
            return _error_response(400, "bad-request", "plan-too-many-targets")
        plan_id = f"plan-{secrets.token_hex(6)}"
        if not jobs.db.create_plan({
            "planId": plan_id,
            "name": name,
            "status": "draft",
            "targets_json": json.dumps(targets),
        }):
            return _error_response(409, "conflict", "plan-exists")
        return JSONResponse(status_code=201, content={"plan": _plan_dto(jobs.db.get_plan(plan_id))})

    @app.post("/plans/{planId}/stage")
    async def stage_plan(planId: str, request: Request):
        err = _check_auth(request)
        if err:
            return err
        plan = jobs.db.get_plan(planId)
        if not plan:
            return _error_response(404, "not-found", "plan-not-found")
        if plan["status"] != "draft":
            return _error_response(409, "conflict", "plan-not-draft")
        try:
            targets = json.loads(plan.get("targets_json") or "[]")
        except (TypeError, ValueError):
            targets = []
        job_ids = []
        stamp = int(time.time() * 1000)
        suffix = planId[-8:]
        for index, target in enumerate(targets):
            url = str(target.get("url") or "") if isinstance(target, dict) else str(target)
            if not url:
                continue
            job_id = f"planjob-{suffix}-{stamp}-{index}"
            # Site plans carry the adapter's rich target (naming hint, referer,
            # page URL, metadata); plain URL plans stay exactly as they were.
            carried: dict = {}
            if isinstance(target, dict):
                for field in ("namingHint", "referer", "pageUrl", "metadata"):
                    value = target.get(field)
                    if value not in (None, "", {}):
                        carried[field] = value
            jobs.enqueue(
                EnqueuePayload(
                    jobId=job_id,
                    items=[ItemInput(itemId=f"planitem-{suffix}-{stamp}-{index}", url=url, **carried)],
                    source=f"plan:{plan['name']}",
                ),
                initialStatus="paused",
            )
            job_ids.append(job_id)
        jobs.db.update_plan(planId, status="staged", job_ids_json=json.dumps(job_ids))
        return JSONResponse(content={
            "plan": _plan_dto(jobs.db.get_plan(planId)), "staged": len(job_ids)})

    @app.post("/plans/{planId}/release")
    async def release_plan(planId: str, request: Request):
        err = _check_auth(request)
        if err:
            return err
        plan = jobs.db.get_plan(planId)
        if not plan:
            return _error_response(404, "not-found", "plan-not-found")
        if plan["status"] != "staged":
            return _error_response(409, "conflict", "plan-not-staged")
        released = 0
        for job_id in _plan_job_ids(plan):
            for item in jobs.db.list_items(job_id):
                if item.get("status") == "paused":
                    jobs.set_state(item["itemId"], ItemState.QUEUED)
                    released += 1
        jobs.db.update_plan(planId, status="released")
        return JSONResponse(content={
            "plan": _plan_dto(jobs.db.get_plan(planId)), "released": released})

    @app.post("/plans/{planId}/cancel")
    async def cancel_plan(planId: str, request: Request):
        err = _check_auth(request)
        if err:
            return err
        plan = jobs.db.get_plan(planId)
        if not plan:
            return _error_response(404, "not-found", "plan-not-found")
        if plan["status"] == "cancelled":
            return _error_response(409, "conflict", "plan-already-cancelled")
        cancelled = 0
        for job_id in _plan_job_ids(plan):
            for item in jobs.db.list_items(job_id):
                if item.get("status") not in _TERMINAL_ITEM_STATUSES:
                    jobs.cancel_item(item["itemId"])
                    cancelled += 1
        jobs.db.update_plan(planId, status="cancelled")
        return JSONResponse(content={
            "plan": _plan_dto(jobs.db.get_plan(planId)), "cancelled": cancelled})

    # ---------------------------------------------------------------- chunk push
    # DEPRECATED (parity plan Phase 3): merged downloads no longer travel as
    # port-carried chunks — segments land as staged parts and merge on disk in
    # the fetch lanes. The routes and their readers stay for older clients;
    # every success carries a Deprecation header so a straggler is visible.

    @app.post("/chunk/{itemId}/{index}")
    async def chunk(itemId: str, index: int, request: Request):
        err = _check_auth(request)
        if err:
            return err
        # A negative index passes FastAPI's int parsing and then f.seek() raises
        # ValueError inside the disk layer, answering 500 for a client mistake.
        if index < 0:
            return _error_response(400, "bad-request", "negative-chunk-index")
        # RT-015: the index is a seek offset (index * 1 MiB) with no upper bound,
        # so one bad client wrote a sparse file at the PB mark. 256 GiB of chunks
        # is past any media here.
        if index > MAX_CHUNK_INDEX:
            return _error_response(400, "bad-request", "chunk-index-too-large")
        # M-43: stream behind the cap. request.body() buffers the whole body
        # before its length is ever compared, so an oversized upload was already
        # in memory by the time it was rejected.
        data = bytearray()
        over_cap = False
        # Bounded drain: once over the cap we stop reading at 2x it. An
        # unbounded drain answers only after the whole body arrives, so a
        # 1 GB upload is 1 GB read before the client sees the 413. The
        # ceiling plus Connection: close still lets a normal overshoot
        # finish writing and read the answer. Do not "simplify" this back
        # to a bare continue.
        drain_ceiling = MAX_CHUNK_BYTES * 2
        drained = 0
        async for piece in request.stream():
            if over_cap:
                drained += len(piece)
                if drained > drain_ceiling:
                    break
                # RT-017: keep draining after the cap so the client finishes
                # writing and reads the 413. Returning mid-stream without
                # draining RSTs the socket (a WSAECONNABORTED abort on the
                # client, which then looks like flaky transport, not a 413).
                continue
            data.extend(piece)
            if len(data) > MAX_CHUNK_BYTES:
                over_cap = True
        if over_cap:
            return JSONResponse(
                status_code=413,
                content=error_body("bad-request", "chunk-too-large"),
                headers={"Connection": "close"},
            )
        data = bytes(data)
        if not data:
            return _error_response(400, "bad-request", "empty-chunk")

        item = jobs.get_item(itemId)
        if not item:
            return _error_response(404, "not-found", "item-unknown")
        if item["status"] == "cancelled":
            return JSONResponse(status_code=200, content={"cancelled": True, "itemId": itemId})
        if item["status"] in ("complete", "failed", "expired"):
            return JSONResponse(status_code=200, content={"cancelled": True, "itemId": itemId})

        try:
            result = jobs.ack_chunk(itemId, index, data)
        except OSError as error:
            # RT-015: a sparse part can still outrun the volume. Report it as a
            # storage condition, not an unexplained 500.
            if getattr(error, "errno", None) == errno.ENOSPC:
                return _error_response(507, "insufficient-storage", "disk-full")
            raise
        if result.get("cancelled"):
            return JSONResponse(status_code=200, content=result,
                                headers=_CHUNK_DEPRECATED_HEADERS)
        return JSONResponse(status_code=200, content=result,
                            headers=_CHUNK_DEPRECATED_HEADERS)

    # ---------------------------------------------------------------- chunk-resume

    @app.post("/chunk-resume")
    async def chunk_resume(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            body = json.loads(raw)
            req = ChunkResumeRequest.model_validate(body)
        except Exception as error:
            return _json_route_error(error, "resume-invalid")
        if req.type != "CHUNK_RESUME":
            return _error_response(400, "bad-request", "resume-type-mismatch")
        ack = jobs.resume_ack(req.itemId)
        return JSONResponse(status_code=200, content=ack,
                            headers=_CHUNK_DEPRECATED_HEADERS)

    # ---------------------------------------------------------------- cancel

    @app.post("/cancel")
    async def cancel(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            body = json.loads(raw)
            itemId = body.get("itemId")
            if not itemId:
                return _error_response(400, "bad-request", "cancel-missing-item")
        except Exception as error:
            return _json_route_error(error, "cancel-invalid")
        event = jobs.cancel_item(itemId)
        if not event:
            return _error_response(404, "not-found", "item-unknown")
        return JSONResponse(status_code=200, content=event)

    # ---------------------------------------------------------------- item state

    @app.post("/items/state")
    async def items_state(request: Request):
        """The worker's reconcile lane: parked hub-queued rows ask the hub what
        became of them, because the stream that settles them may have died with
        a restart. Bulk by design — one pass, one request."""
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            body = json.loads(raw)
            item_ids = [str(i) for i in (body.get("itemIds") or [])][:200]
        except Exception as error:
            return _json_route_error(error, "items-state-invalid")
        events = []
        for item_id in item_ids:
            event = jobs.item_event(item_id)
            if event:
                events.append(event)
        return JSONResponse(status_code=200, content={"events": events})

    # ---------------------------------------------------------------- command

    # ---------------------------------------------------------------- presentation
    # RT-PRESENT: the dispense that keeps a 178-link page from becoming 178
    # windows. A browser asks for work, gets at most `limit` stored URLs, and the
    # hub marks them presented so the next ask moves forward instead of handing
    # out the same stale three. `waiting` is the number the console shows as the
    # queued tally — URLs still unopened, which is not the same set as downloads
    # in flight and never was.

    @app.post("/next")
    async def next_batch(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            payload = (NextPayload.model_validate(json.loads(raw))
                       if raw and raw.strip() else NextPayload())
        except Exception as error:
            return _json_route_error(error, "next-invalid")
        # RT-LEASE: asking for work is also the moment stale work frees up -- a
        # batch handed to a browser that never opened its tabs would otherwise sit
        # out of the queue forever. Reported separately from `waiting` rather than
        # folded into it: "12 waiting, 1 lease expired" is two actionable facts,
        # one number is not.
        reclaimed = jobs.db.reclaim_presented()
        picked = jobs.db.list_unpresented(limit=payload.limit, browser=payload.browser)
        stamp = utc_now_iso()
        marked = jobs.db.mark_presented([it["itemId"] for it in picked], when=stamp)
        return JSONResponse(status_code=200, content={
            "type": "NEXT_ACK",
            "browser": payload.browser,
            "limit": payload.limit,
            "marked": marked,
            "reclaimed": reclaimed,
            "waiting": jobs.db.count_unpresented(browser=payload.browser),
            "items": [{"itemId": it["itemId"], "jobId": it.get("jobId"),
                       "url": it.get("url"), "referer": it.get("referer"),
                       "lane": it.get("lane"), "proxy": it.get("proxy"),
                       "presentedAt": stamp} for it in picked],
        })

    @app.post("/remint")
    async def remint(request: Request):
        """RT-DISPENSE: the browser hands the fresh link back.

        Two callers, two meanings: a `paused` row is a deferred mint being
        released to the pool (no re-mint budget spent), an `expired`/`failed`
        row is the browser volunteering a new token for a link that died on it
        (remint_item's single-flight budget applies). Anything else is answered
        honestly as a no-op rather than silently ignored.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            body = json.loads((await _read_json_body(request)).decode() or "{}")
        except Exception as error:
            return _json_route_error(error, "remint-invalid")
        item_id = str((body or {}).get("itemId") or "").strip()
        fresh = str((body or {}).get("url") or "").strip()
        if not item_id:
            return _error_response(400, "bad-request", "itemId required")
        item = jobs.db.get_item(item_id)
        if not item:
            return _error_response(404, "not-found", "item-unknown")
        status = item.get("status")
        if status == "paused":
            event = jobs.release_paused(item_id, fresh)
            if not event:
                return JSONResponse(status_code=200, content={
                    "type": "REMINT_ACK", "itemId": item_id,
                    "status": "paused", "released": False})
        elif status in ("expired", "failed") and fresh:
            event = jobs.remint_item(item_id, fresh)
        else:
            return JSONResponse(status_code=200, content={
                "type": "REMINT_ACK", "itemId": item_id,
                "status": status, "released": False})
        return JSONResponse(status_code=200, content={
            "type": "REMINT_ACK", "itemId": item_id,
            "status": "queued", "released": bool(event)})

    @app.post("/command")
    async def command(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            payload = CommandPayload.model_validate(json.loads(raw))
        except Exception as error:
            return _json_route_error(error, "command-invalid")

        if payload.type == "complete":
            if not payload.itemId:
                return _error_response(400, "bad-request", "complete-missing-item")
            try:
                event = jobs.complete_item(payload.itemId)
            except ValueError:
                return _error_response(409, "incomplete", "incomplete")
            if not event:
                return _error_response(404, "not-found", "item-unknown")
            return JSONResponse(status_code=200, content=event)

        if payload.type == "pause":
            if not payload.itemId:
                return _error_response(400, "bad-request", "pause-missing-item")
            # RT-010: an unknown itemId is a 404, not a silent 200 {}; a
            # terminal item is a 409 conflict, not a no-op. Mirrors reprioritize.
            item = jobs.get_item(payload.itemId)
            if not item:
                return _error_response(404, "not-found", "item-unknown")
            if item["status"] in _TERMINAL_ITEM_STATUSES:
                return _error_response(409, "conflict", "item-terminal")
            event = jobs.set_state(payload.itemId, ItemState.PAUSED)
            return JSONResponse(status_code=200, content=event)

        if payload.type == "resume":
            if not payload.itemId:
                return _error_response(400, "bad-request", "resume-missing-item")
            item = jobs.get_item(payload.itemId)
            if not item:
                return _error_response(404, "not-found", "item-unknown")
            if item["status"] in _TERMINAL_ITEM_STATUSES:
                return _error_response(409, "conflict", "item-terminal")
            if item.get("errorClass") == "delegated":
                return _error_response(409, "conflict", "item-delegated")
            state = (ItemState.QUEUED if item["status"] == ItemState.PAUSED.value
                     else ItemState(item["status"]))
            event = jobs.set_state(payload.itemId, state)
            return JSONResponse(status_code=200, content=event)

        if payload.type == "reprioritize":
            if not payload.itemId or payload.priority is None:
                return _error_response(400, "bad-request", "reprioritize-invalid")
            item = jobs.get_item(payload.itemId)
            if not item:
                return _error_response(404, "not-found", "item-unknown")
            jobs.db.update_item(payload.itemId, priority=payload.priority)
            return JSONResponse(status_code=200, content={"itemId": payload.itemId, "priority": payload.priority})

        if payload.type == "retry":
            if not payload.itemId:
                return _error_response(400, "bad-request", "retry-missing-item")
            try:
                event = jobs.retry_item(payload.itemId)
            except ValueError as exc:
                # A row that exists but is not in a re-armable state is a
                # conflict, not a 404 and not a silent 200. `code` stays a stable
                # token for the popup to switch on; the state it refused is in
                # the exception message and the ledger, not in the code slot
                # (`_error_response` has exactly two string fields: error, code).
                print(f"hub: retry refused for {payload.itemId}: {exc}")
                return _error_response(409, "not-retryable", "item-state")
            if not event:
                return _error_response(404, "not-found", "item-unknown")
            return JSONResponse(status_code=200, content=event)

        return _error_response(400, "bad-request", "unknown-command")

    # ---------------------------------------------------------------- ledger-events

    @app.post("/ledger-events")
    async def ledger_events(request: Request):
        err = _check_auth(request)
        if err:
            return err
        try:
            raw = await _read_json_body(request)
            data = json.loads(raw)
            events = data if isinstance(data, list) else [data]
            results = []
            for e in events:
                ev = LedgerEvent.model_validate(e)
                results.append(jobs.add_ledger_event(ev))
        except Exception as error:
            return _json_route_error(error, "ledger-invalid")
        return JSONResponse(status_code=200, content={"results": results})

    # ---------------------------------------------------------------- events (SSE)

    @app.post("/events-ticket")
    async def events_ticket(request: Request):
        """Mint a short-lived single-use ticket for the SSE stream. Bearer via
        header only (the console's EventSource cannot set headers, so it POSTs
        with the Authorization header it already holds for /api/jobs)."""
        err = _check_auth(request)
        if err:
            return err
        return JSONResponse(status_code=200, content={"ticket": _mint_ticket(), "ttl": EVENT_TICKET_TTL_SEC})

    @app.get("/events")
    async def events(request: Request):
        nonlocal open_event_streams
        # RT-008: prefer ?ticket= (single-use, 15s). ?token= still works as a
        # deprecated fallback so an old client is not cut off; the header path
        # (Authorization: Bearer) is unaffected. A ticket on any other route is
        # not a credential — only /events reads it.
        ticket = request.query_params.get("ticket")
        if ticket:
            origin_err = _check_origin(request)
            if origin_err:
                return origin_err
            if not _consume_ticket(ticket):
                return JSONResponse(status_code=403, content=error_body("unauthorized", "bad-ticket"))
        else:
            err = _check_auth(request)
            if err:
                return err
        # M-40: one UI tab is one stream; a loop of reconnecting clients used to
        # each hold a queue and a generator forever. Bound the concurrent
        # streams and refuse past the cap.
        if open_event_streams >= MAX_EVENT_STREAMS:
            return _error_response(503, "too-many-streams")
        open_event_streams += 1

        jobs_list = jobs.db.list_jobs()
        # RT-JOBS: the snapshot renders scalars only (_item_view), and a full
        # list_items() at 742 rows spent ~0.8 s decoding cookie/header blobs it
        # never showed. Every SSE connect and reconnect paid that.
        items = jobs.db.list_items(lean=True)
        snapshot = telemetry.snapshot(jobs_list, items)

        async def _bounded_stream():
            nonlocal open_event_streams
            try:
                async for chunk in telemetry.event_stream(
                    snapshot, disconnected=request.is_disconnected):
                    yield chunk
            finally:
                open_event_streams -= 1

        return StreamingResponse(
            _bounded_stream(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
                "Connection": "keep-alive",
            },
        )

    lane2 = Lane2Direct(disk, jobs, telemetry)
    lane3 = Lane3Advanced(disk, jobs, telemetry,
                          network_only=bool(config.get("networkOnly")))
    lane3_widepipe = lane3_widepipe or Lane3Widepipe(config, disk, jobs, telemetry)

    # Start a background worker to process enqueued jobs
    # RT-WIDTHCFG: the width was env-only, so every "3 at a time" meant restarting
    # with a variable in front of the launcher. config.json now carries it and the
    # env still overrides (the operator experiment keeps its escape hatch).
    try:
        configured_width = int(config.get("maxWorkers") or 4)
    except (TypeError, ValueError):
        configured_width = 4
    MAX_WORKERS = _max_workers_from_env(configured_width)
    # M-40: bounded submissions per pump pass (two waves of the pool).
    MAX_SUBMITS_PER_PASS = MAX_WORKERS * 2
    
    def process_item(item):
        """Process a single download item."""
        if not resource_reserve.evaluate(config.get("resourceReserve"))["allowed"]:
            return
        item_id = item["itemId"]
        # RT-PUMP: the pool hands this a LEAN row — the pump picks work out of
        # list_items(lean=True), which is 0.018 s against 0.820 s at 742 rows.
        # The lanes are the opposite customer: they read `headers`, `cookies` and
        # `metadata`, and those are exactly the blobs the lean read leaves as
        # stored strings (RT-JOBS pinned that difference). So the row is re-read
        # whole here — one get_item per dispatched item, a few milliseconds —
        # instead of the whole table being decoded in full on every pump pass.
        # The pump pass runs unthrottled while anything is in flight, so the old
        # full read was paid roughly once a second for the length of every burst.
        whole = jobs.db.get_item(item_id)
        if whole:
            item = whole
        # RT-ATTEMPT: one row per finished try, written in the finally below.
        # The counter on the item says how many tries happened; this says what
        # each one was. `lane` stays None until a lane is actually chosen, so a
        # failure before dispatch is recorded as "no lane", not as the lane that
        # never ran.
        started = time.monotonic()
        attempt_fact = {"lane": None, "outcome": "exception",
                        "errorClass": ErrorClass.HUB_INTERNAL, "errorCode": "aborted"}
        # RT-ATTEMPTBYTES: the last number a lane reported for THIS try, kept in
        # the worker's own pocket. jobs._terminate_item zeroes items.bytesDone as
        # part of releasing the .part - correct for the next retry, which must Range
        # from 0 because the file is gone - but record_attempt falls back to reading
        # that column, so an attempt that moved 336 MB and then lost its socket
        # recorded 0 and looked identical to one that never started. Measured on the
        # live hub, dated because the table moves (650 rows in the 2026-12-16 snapshot,
        # 656 by the evening): 71 of 71 failed rows and 45 of 45 expired rows read 0
        # bytes. That is the invariant to keep — a settled failure moved nothing — so a
        # failed row that DID move bytes is the anomaly worth hunting. Bound
        # before the try, because the finally has to be able to name a value even
        # when the try died before a lane ran.
        moved = {"bytes": None}
        try:
            # M-64: worker stdout is a log surface; a signed query in it is
            # a credential at rest.
            print(f"Worker: processing {item_id} from {_redact_url(item.get('url', 'unknown'))}")
            # RT-DURATION: the run clock starts here, not at the terminal write,
            # so the column is the download and not the download plus whatever it
            # sat queued. Re-stamped on every dispatch, because the row describes
            # the try that produced it; the trail of every earlier try is in
            # attempts and keeps its own ms.
            jobs.db.update_item(item_id, startedAt=utc_now_iso())
            jobs.set_state(item_id, ItemState.DOWNLOADING)
            
            def on_progress(item_id, bytes_done):
                """Emit progress event."""
                if bytes_done is not None:
                    moved["bytes"] = bytes_done
                try:
                    jobs.db.update_item(item_id, bytesDone=bytes_done)
                    telemetry.emit({
                        "type": "progress",
                        "jobId": item.get("jobId"),
                        "itemId": item_id,
                        "bytesDone": bytes_done,
                        # The extension's determinate bar reads bytesTotal;
                        # without it every hub download renders indeterminate
                        # even when the total was declared at enqueue.
                        "bytesTotal": item.get("bytesTotal"),
                        "ts": time.time()
                    })
                except Exception as e:
                    print(f"Progress emit error: {e}")
            
            if config.get("networkOnly"):
                fresh = _network_fresh_url(item, lane2)
                if fresh and fresh != item.get("url"):
                    jobs.db.update_item(item_id, url=fresh)
                    item = dict(item, url=fresh)
            lane = choose_lane(item, lane2=lane2, lane3_advanced=lane3,
                              lane3_widepipe=lane3_widepipe, db=jobs.db,
                              network_only=bool(config.get("networkOnly")))
            host = host_of(item.get("url"))
            lane_name = type(lane).__name__
            result = lane.fetch_item(item, on_progress=on_progress)
            if (result.get("escalate") == ESCALATE_MANIFEST
                    and lane_name != Lane3Widepipe.__name__):
                # The plain lane fetched a playlist body from a URL with no
                # manifest suffix (measured: 41 signed cdn.gff.network/p/<token>
                # crawl items completed as extensionless 9 KB–130 KB playlist
                # text). Dispatch is URL-shaped and could not know; only the
                # bytes could. One hop to the segment lane — if it fails, that
                # failure is the item's answer and the item does not loop.
                print(f"Worker: manifest escalation for {item_id} "
                      f"({result.get('code')})")
                lane_name = Lane3Widepipe.__name__
                lane = lane3_widepipe
                item = dict(item, manifestByContent=True,
                            manifestKind=result.get("manifestKind") or "hls")
                # Use the minted stream URL, not the original page URL —
                # the segment lane must fetch the HLS manifest, not HTML.
                if result.get("streamUrl"):
                    item = dict(item, url=result["streamUrl"])
                result = lane.fetch_item(item, on_progress=on_progress)
            if result.get("degraded") and lane_name != "Lane2Direct":
                # The degraded lane already failed this host's item once; the
                # retry below is the plain lane's outcome, recorded under its
                # own name so the ledger learns both facts.
                degraded_status = lane_memory.classify_lane_error(
                    result.get("code") or "degraded", error_class=result.get("error"))
                jobs.db.note_lane_outcome(
                    host, lane_name, False, degraded_status,
                    # RT-LANEBLAME: same rule as the main arm — an unavailable
                    # verdict is not this lane's defect, including when the
                    # verdict came from a degraded lane handing the item back.
                    counts_fail=degraded_status != "unavailable")
                lane_name = "Lane2Direct"
                result = lane2.fetch_item(item, on_progress=on_progress)
            # RT-LANEFACT: the row said who was ASKED. After the manifest
            # escalation or the degraded fallback it must say who RAN, or the
            # table is a claim about intent and the operator reads it as a fact.
            # Measured 2026-12-14: lane_outcomes carried 60 Lane3Widepipe
            # successes for cdn.gff.network while zero rows on that host read
            # lane='widepipe' — 556 of them read 'server-safe'.
            jobs.db.update_item(item_id, lane=lane_label(lane_name))
            error = result.get("error")
            # RT-EXPIRED: a dead signed link is not evidence against the lane.
            # Two lanes can say it — the plain lane on 410, the segment lane on
            # a 403 key — and both are the same operator fact: the URL died
            # while it waited. The ledger stamp still goes in (`status` records
            # what the lane saw) but it does not count toward the three-fails
            # demotion, so a host whose minted links age out before the pool
            # reaches them stops silently closing the lane that was only first
            # to notice.
            dead_link = error in DEAD_LINK_ERRORS
            if error:
                status = ("unavailable" if dead_link
                          else lane_memory.classify_lane_error(
                              result.get("code"), error_class=error))
            else:
                status = None
            # RT-LANEBLAME: one rule decides who is charged, and it is the rule
            # the classifier already states. `classify_lane_error` calls a dead
            # exit and a hub that could not reach the origin "unavailable", and
            # its own comment says a dead exit "says nothing about the lane that
            # noticed it" — yet only the dead-LINK arm was exempt from the
            # three-fails demotion. Measured 2026-12-16 on terminal rows:
            # 48 expired-url + 1 signing-expired were exempt, while **31
            # hub-offline + 16 proxy-down** (47 of 116 failures, 41 %) still
            # charged the lane for the network. A hub restart window therefore
            # closed lanes that had done nothing wrong. No test pinned the old
            # charging, so this is not reversing a settled decision.
            jobs.db.note_lane_outcome(host, lane_name, not error, status,
                                      counts_fail=status != "unavailable")
            fresh_url = str(result.get("freshUrl") or "")
            reminted = (bool(dead_link) and bool(fresh_url)
                        and int(item.get("retryAttempt") or 0) < REMINT_ATTEMPTS)
            if reminted:
                # RT-REMINT: the lane found a live URL on the item's own page, so
                # this row is not dead — it is a re-queue with a new token and its
                # bytes still on disk. Deliberately placed BEFORE expire_item,
                # because that is the teardown which releases the .part and zeroes
                # bytesDone (jobs.py:319-322): measured 2026-12-17, every expired
                # row died mid-pull, so the old path discarded a median 6.5 minutes
                # of pulling to save nothing.
                jobs.remint_item(item_id, fresh_url)
                print(f"Worker: re-minted the link for {item_id}: "
                      f"{_redact_url(result.get('code'))} -> "
                      f"{_redact_url(fresh_url)[:60]}")
                attempt_fact.update(outcome="re-minted", errorClass=error,
                                    errorCode=result.get("code"), lane=lane_name)
            elif dead_link:
                print(f"Worker: expired link for {item_id}: {_redact_url(result.get('code'))}")
                jobs.expire_item(item_id, error, result.get("code"))
                attempt_fact.update(outcome="expired", errorClass=error,
                                    errorCode=result.get("code"), lane=lane_name)
            elif error:
                print(f"Worker: error for {item_id}: {_redact_url(error)}")
                jobs.fail_item(item_id, error or ErrorClass.HUB_OFFLINE, result.get("code"))
                attempt_fact.update(outcome="failed",
                                    errorClass=error or ErrorClass.HUB_OFFLINE,
                                    errorCode=result.get("code"), lane=lane_name)
            else:
                print(f"Worker: completed {item_id}")
                jobs.complete_item(item_id)
                # RT-PROBE: the demotion is paid for by this item. Clear the
                # plain lane's counter only when the advanced lane was chosen BY
                # the ledger — an item the caller tagged 'advanced' proves the
                # tag works, not that the plain lane is guilty.
                if (lane_name == Lane3Advanced.__name__
                        and str(item.get("lane") or "") != "advanced"):
                    jobs.db.reset_lane_fail(host, "Lane2Direct")
                elif (lane_name != "Lane2Direct"
                      and str(item.get("lane") or "") != lane_label(lane_name)):
                    # RT-LANEDOOR: the same exit, reachable from the lane that
                    # actually delivers this corpus. Only the ledger or the bytes
                    # may put a lane here — a caller-tagged item proves the tag
                    # works, not that the plain lane is innocent, which is
                    # RT-PROBE's rule kept intact — and the predicate refuses to
                    # clear anything unless another lane has been succeeding on
                    # this host NEWER than the plain lane's last failure. On
                    # cdn.gff.network that is 113 successes to the plain lane's
                    # 160-fail streak, and without this arm the streak can never
                    # end while the host stays busy.
                    if lane_memory.plain_streak_outlived(jobs.db.lane_outcomes(host)):
                        jobs.db.reset_lane_fail(host, lane_memory.PLAIN_LANE)
                attempt_fact.update(outcome="complete", errorClass=None,
                                    errorCode=result.get("code"), lane=lane_name)
        except Exception as e:
            if isinstance(e, OSError):
                detail = _disk_error_code(e)
                print(f"Worker: filesystem error for {item_id}: {detail}")
            else:
                detail = f"{type(e).__name__}: {e}"
                print(f"Worker: exception for {item_id}: {e}")
            attempt_fact.update(outcome="exception",
                                errorClass=ErrorClass.HUB_INTERNAL, errorCode=detail)
            try:
                jobs.fail_item(item_id, ErrorClass.HUB_INTERNAL, detail)
            except Exception as fail_error:
                # The item is already known-broken; a failure to record it must not
                # take the worker with it, but it must not be silent either.
                print(f"Worker: fail_item({item_id}) also failed: {fail_error}")
        finally:
            # One clock for both facts written below, so the row and its attempt
            # trail can never disagree about how long the try was (RT-DURATION).
            duration_ms = int((time.monotonic() - started) * 1000)
            # Recording the try must never be the thing that kills a worker, and
            # it must never be silent when it fails - same rule as fail_item above.
            try:
                jobs.db.update_item(item_id, durationMs=duration_ms)
            except Exception as duration_error:
                print(f"Worker: durationMs({item_id}) failed: {duration_error}")
            try:
                jobs.db.record_attempt(
                    item_id,
                    attempt=int(item.get("retryAttempt") or 0),
                    # The attempts table speaks the row's dialect, not the
                    # worker's: "server-safe", matching items.lane, so one read
                    # of a row and its trail never needs a translation table.
                    lane=lane_label(attempt_fact.get("lane")),
                    outcome=attempt_fact.get("outcome"),
                    errorClass=attempt_fact.get("errorClass"),
                    errorCode=attempt_fact.get("errorCode"),
                    ms=duration_ms,
                    # Whose bytes: the last value the lane itself reported, so a
                    # failure keeps the size of its try after the teardown zero.
                    # 0/None falls through to the existing item-row read, which is
                    # the honest answer for a try that never moved.
                    bytesDone=(moved["bytes"] if moved["bytes"] else None),
                    # RT-ROUTE: the trail names the hop that actually ran.
                    # items.proxy still holds the request, so the attempt row
                    # loses nothing by being factual instead of a copy of it —
                    # and a retry that left the house a different way is
                    # exactly the fact an attempt exists to keep.
                    proxy=(jobs.db.item_route(item_id) or item.get("proxy")))
            except Exception as record_error:
                print(f"Worker: record_attempt({item_id}) failed: {record_error}")
    
    # RT-PUMP: the pool's two read contracts — pick from a lean table, work on a
    # whole row — are the kind of thing that silently reverts to one read for
    # both. Exposed so a test can drive process_item with a lane of its own
    # instead of reading the source to find out.
    app.state.process_item = process_item
    app.state.lanes = {"lane2": lane2, "lane3_advanced": lane3, "lane3_widepipe": lane3_widepipe}

    def job_worker():
        """Worker pool that processes queued items concurrently."""
        print("Worker: starting concurrent job_worker pool")
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS)
        futures = {}
        reserve_blocked = False

        while not worker_stop.is_set():
            try:
                # RT-STARVEDPAUSED: re-queue paused rows that were never presented.
                # A staged plan parks items paused waiting for a browser to mint a
                # fresh link; if the browser never comes they rot forever. The sweep
                # runs at the head of every pump pass so the reclaimed rows land in
                # the same pass that reads the queue.
                starved = jobs.db.reclaim_stale_paused()
                if starved:
                    print(f"Worker: re-queued {starved} starved paused row(s)")

                # Submit new queued items
                # RT-PUMP: lean. This read exists to answer "which ids are
                # queued and in what order", and the pass is not throttled while
                # a burst is in flight, so a full read here paid the cookie/header
                # decode for every row in the table once per pass. process_item
                # re-reads the one row it actually works on.
                all_items = jobs.db.list_items(lean=True)
                # Higher priority first, then oldest: a reprioritize is only real
                # if the pump honours it, and ties must stay fair.
                queued = sorted(
                    (item for item in all_items if item.get("status") == "queued"),
                    key=lambda item: (-int(item.get("priority") or 50), item.get("created_at") or ""),
                )

                # M-40's reason is still valid — a pass that submitted the whole
                # queue grew the future map without bound and re-listed everything
                # anyway — but its bound was per-pass, so the pool's excess sat in
                # the executor's FIFO where the pump could no longer re-order it.
                # RT-PUMPCAP claims only what the pool can start; the next pass
                # re-sorts, so priority is decided by the pump every time.
                reserve = resource_reserve.evaluate(config.get("resourceReserve"))
                blocked = bool(queued) and not reserve["allowed"]
                if blocked != reserve_blocked:
                    if blocked:
                        print("Worker: resource reserve holds queued jobs: "
                              + ", ".join(reserve["reasons"]))
                    else:
                        print("Worker: resource reserve released")
                    reserve_blocked = blocked
                dispatch = ([] if blocked else _dispatch_ids(
                    queued, futures, MAX_WORKERS, MAX_SUBMITS_PER_PASS))
                submitted = 0
                for item in dispatch:
                    # A quit between the listing above and this loop must not
                    # dispatch a full batch behind the stop event.
                    if worker_stop.is_set():
                        break
                    future = executor.submit(process_item, item)
                    futures[item["itemId"]] = future
                    submitted += 1

                # Remove completed futures
                done_futures = [item_id for item_id, future in futures.items() if future.done()]
                for item_id in done_futures:
                    del futures[item_id]

                if not queued and not futures:
                    worker_stop.wait(2)
                elif submitted == 0:
                    # A pass that submitted nothing must not hot-spin. Healthy:
                    # this only happens between bursts (the cap is reached or
                    # every queued id already has a future). Wedged: a pump
                    # whose futures complete without ever running (observed
                    # 2026-12-06 — a console-launched hub whose stdout pipe
                    # died spun two cores for an hour this way) gets throttled
                    # to 1 Hz instead of eating the box.
                    worker_stop.wait(1)
            except Exception as e:
                print(f"Worker pool error: {e}")
                worker_stop.wait(5)

        # Without this the daemon thread keeps calling jobs.db after the test
        # fixture (and a graceful hub shutdown) has closed the database. That
        # is what produced the interpreter-shutdown access violation.
        executor.shutdown(wait=False, cancel_futures=True)
        print("Hub worker pool stopped")

    print("Hub: creating worker pool thread")
    worker_thread = threading.Thread(target=job_worker, daemon=True)
    worker_handle["thread"] = worker_thread
    print("Hub: starting worker pool thread")
    worker_thread.start()
    print("Hub worker pool started")


    # Hub web UI
    @app.get("/")
    async def ui_root():
        ui_path = Path(__file__).parent / "ui" / "index.html"
        if ui_path.exists():
            from fastapi.responses import FileResponse
            return FileResponse(ui_path)
        return {"message": "Hub API running. UI not found."}

    # Browsers ask for a favicon unprompted; a 405 on every load is a console
    # error nobody can act on. Answer the ask with nothing.
    @app.get("/favicon.ico")
    async def favicon():
        from fastapi.responses import Response
        return Response(status_code=204)

    # The console script rides beside the shell. Extracted from index.html so
    # the jest suite can load it and pin the controls; public like the shell,
    # because it contains no data — every row it renders comes from the
    # authenticated /api/jobs.
    @app.get("/console.js")
    async def console_js():
        ui_path = Path(__file__).parent / "ui" / "console.js"
        if ui_path.exists():
            from fastapi.responses import FileResponse
            return FileResponse(ui_path, media_type="application/javascript")
        from fastapi.responses import PlainTextResponse
        return PlainTextResponse("", status_code=404)

    @app.get("/desktop.js")
    async def desktop_js():
        ui_path = Path(__file__).parent / "ui" / "desktop.js"
        if ui_path.exists():
            from fastapi.responses import FileResponse
            return FileResponse(ui_path, media_type="application/javascript")
        from fastapi.responses import PlainTextResponse
        return PlainTextResponse("", status_code=404)

    @app.get("/console.css")
    async def console_css():
        ui_path = Path(__file__).parent / "ui" / "console.css"
        if ui_path.exists():
            from fastapi.responses import FileResponse
            return FileResponse(ui_path, media_type="text/css")
        from fastapi.responses import PlainTextResponse
        return PlainTextResponse("", status_code=404)

    # Jobs API for UI
    @app.get("/api/desktop")
    def api_desktop(request: Request):
        err = _check_auth(request)
        if err:
            return err
        worker = config.get("desktopWorker") or {}
        if not worker.get("enabled"):
            return JSONResponse(status_code=200, content={"online": False,
                                                         "enabled": False, "jobs": []})
        base = str(worker.get("base") or "http://127.0.0.1:18791").rstrip("/")
        if urllib.parse.urlsplit(base).hostname not in ("127.0.0.1", "localhost", "::1"):
            return _error_response(400, "bad-request", "desktop-not-loopback")
        body = desktop_worker.snapshot(base)
        body["enabled"] = True
        return JSONResponse(status_code=200, content=body)

    @app.get("/api/summary")
    async def api_summary(request: Request):
        """Table-wide queue shape: counts, the oldest waiter, top failure reasons.

        RT-SUMMARY: the console's seven cards are aggregates, and deriving them
        from a row page makes the card a page-level claim. This answers from the
        table with SQL GROUP BY — measured 0.009 s against 1.5-2.1 s for
        /api/jobs on the same 742-row database — so the cards stay truthful as
        the table grows and the 5 s poll stops re-shipping 546 KB to render
        twenty rows.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            reason_limit = max(1, min(50, int(request.query_params.get("reasons", 12))))
        except (TypeError, ValueError):
            reason_limit = 12
        body = jobs.db.queue_summary(reason_limit, since=BOOT_AT)
        # RT-WAITLINE: the pump's width lives in this scope (MAX_WORKERS, from
        # _max_workers_from_env), not in SQL, and the CLI cannot print what a
        # queued URL is waiting behind without it. Measured on the live table
        # 2026-12-16: 4 rows downloading with the default width of 4 and 2 rows
        # queued whose updated_at still equals created_at — never claimed. The
        # status line was blaming a browser for a full pool. The DB stays
        # data-only; the width is stamped by the process that chose it.
        body["maxWorkers"] = int(MAX_WORKERS)
        body["networkOnly"] = bool(config.get("networkOnly"))
        body["resourceReserve"] = resource_reserve.evaluate(config.get("resourceReserve"))
        return JSONResponse(status_code=200, content=body)

    @app.get("/api/names")
    async def api_names(request: Request):
        """What the library root holds that the operator cannot use (RT-NAMEAUDIT).

        The library is where the operator actually looks, and nothing in the hub
        read it back: measured 2026-12-16, 1646 files under the root, 53 of them
        named with no suffix at all (61 rows claim them, all `complete`, 3.3–9.8
        MB of real MP4/MKV bytes Windows cannot open by name), 1 zero-byte file,
        and no surface said so. `sniff_container` fixes that at rename time but
        shipped on 2026-12-14, so it never repaired what had already landed.

        Read-only by design — a repair renames files in the operator's library and
        must be their decision, not a background sweep's. `.json` sidecars and
        `.part` bodies are not counted as contents; see DiskManager.audit_names.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            limit = max(1, min(50, int(request.query_params.get("limit", 10))))
        except (TypeError, ValueError):
            limit = 10
        return JSONResponse(status_code=200, content=jobs.disk.audit_names(
            jobs.db.final_names(), limit=limit))

    @app.post("/api/names/fix")
    async def api_names_fix(request: Request):
        """Rename the extensionless landed files (RT-NAMEFIX).

        Mutation, so it lives behind an explicit ask rather than a sweep: the CLI
        only posts here when the operator typed `hub names fix`. The rename and the
        `finalName` write happen together (jobs.repair_names), and each move is
        journalled to `.names-repair.jsonl` in the landing root.

        `dryRun=1` answers the same shape without touching anything, so the
        operator can see the list first on a library of 896 files.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            limit = max(1, min(1000, int(request.query_params.get("limit", 200))))
        except (TypeError, ValueError):
            limit = 200
        dry_run = str(request.query_params.get("dryRun") or "").lower() in (
            "1", "true", "yes", "on")
        return JSONResponse(status_code=200, content=jobs.repair_names(
            limit=limit, dry_run=dry_run))

    @app.get("/api/bootlog")
    async def api_bootlog(request: Request):
        """The lines this hub's boot printed (RT-BOOTLOG).

        They exist because pythonw has no console: the desktop run measured
        0 bytes in both hub-live.log and hub-live.err.log after a full boot,
        so the policy block — SOCKS source, reclaimed rows, the orphan sweep,
        the retention decision — was printed into the void. `captured: false`
        is a real answer, not an empty one: it means this process started before
        the capture existed, so the operator's action is a restart.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            want = max(1, min(500, int(request.query_params.get("lines", 200))))
        except (TypeError, ValueError):
            want = 200
        return JSONResponse(status_code=200, content=bootlog.snapshot(want))

    @app.post("/api/delegate")
    async def api_delegate(request: Request):
        """Atomically hold one queued row for another machine to run."""
        err = _check_auth(request)
        if err:
            return err
        try:
            body = json.loads(await _read_json_body(request))
        except JsonBodyTooLarge as error:
            return _json_route_error(error, "delegate-invalid")
        except Exception:
            body = {}
        item_id = str(body.get("itemId") or "")
        target = str(body.get("target") or "desktop")
        item = jobs.get_item(item_id) if item_id else None
        if not item:
            return _error_response(404, "not-found", "item-unknown")
        if item.get("status") not in ("queued", "expired"):
            return _error_response(409, "conflict", "item-not-queued")
        previous = item["status"]
        # Delegation is an explicit handoff, not an implicit worker transition:
        # this endpoint admits expired rows and must be able to hold one while
        # preserving previousStatus for release. Other terminal rows never reach
        # this call because of the guard above.
        event = jobs.set_state(item_id, ItemState.PAUSED, _allow_terminal=True,
                               errorClass="delegated", errorCode=target)
        return JSONResponse(status_code=200, content={"item": item,
                                                     "delegated": target,
                                                     "previousStatus": previous,
                                                     "event": event})

    @app.post("/api/delegate/release")
    async def api_delegate_release(request: Request):
        """Return a held row to this hub when the other machine refuses it."""
        err = _check_auth(request)
        if err:
            return err
        try:
            body = json.loads(await _read_json_body(request))
        except JsonBodyTooLarge as error:
            return _json_route_error(error, "delegate-invalid")
        except Exception:
            body = {}
        item_id = str(body.get("itemId") or "")
        item = jobs.get_item(item_id) if item_id else None
        if not item:
            return _error_response(404, "not-found", "item-unknown")
        if item.get("status") != "paused" or item.get("errorClass") != "delegated":
            return _error_response(409, "conflict", "item-not-delegated")
        previous = str(body.get("previousStatus") or "queued")
        if previous not in ("queued", "expired"):
            return _error_response(400, "bad-request", "delegate-status-invalid")
        event = jobs.set_state(item_id, ItemState(previous),
                               errorClass=None, errorCode=None)
        return JSONResponse(status_code=200, content=event)

    @app.post("/api/retry")
    async def api_retry(request: Request):
        """Re-arm a batch of terminal rows — RT-BULK.

        Body `{"itemIds": [...]}`, answer
        `{"retried": [...], "refused": [{"itemId","reason"}], "missing": [...],
        "count": n, "requested": n}`. One call instead of N: 202 rows through
        /command would be 202 round trips and 202 chances for the browser to
        drop one mid-flight, and the operator's click is a single act with a
        single result.

        The bound (1000) is a browser holding a filtered page, not a script
        draining the table — the console's own list tops out at one row per
        item it can see, and a caller that wants more than a thousand rows
        re-armed is asking for a queue, not a click.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            body = await request.json()
        except (ValueError, TypeError):
            return _error_response(400, "bad-request", "retry-body")
        ids = body.get("itemIds") if isinstance(body, dict) else None
        if not isinstance(ids, list) or not ids:
            return _error_response(400, "bad-request", "retry-no-items")
        if len(ids) > 1000:
            return _error_response(400, "bad-request", "retry-too-many")
        return JSONResponse(status_code=200, content=jobs.retry_many(ids))

    @app.post("/api/prune")
    async def api_prune(request: Request):
        """Clear terminal rows by STATUS — RT-PRUNE-EXPIRED.

        Body `{"statuses": ["expired", ...]}`, answer
        `{"itemsPruned": n, "jobsPruned": n, "statuses": [...], "ledgerKept": n}`.
        The age-gated `prune_terminal` never fires under `retention_days: 0`, so
        a hub that keeps its history also keeps every dead link forever. This is
        the on-demand counterpart: the operator names the statuses (default
        `expired`), the hub clears them. `complete` and `failed` are not pruned
        unless named — a failed row may be retryable, a complete row is library.
        """
        err = _check_auth(request)
        if err:
            return err
        try:
            body = await request.json()
        except (ValueError, TypeError):
            body = {}
        statuses = body.get("statuses") if isinstance(body, dict) else None
        if not isinstance(statuses, list) or not statuses:
            statuses = ["expired"]
        allowed = {"expired", "failed", "cancelled"}
        bad = [s for s in statuses if s not in allowed]
        if bad:
            return _error_response(400, "bad-request",
                                   f"prune-statuses: {','.join(bad)} not prunable "
                                   f"(allowed: {','.join(sorted(allowed))})")
        return JSONResponse(status_code=200, content=jobs.db.prune_expired(tuple(statuses)))

    @app.get("/api/jobs")
    async def api_jobs(request: Request):
        # The shell at "/" is static and public; the rows are not. Anything that
        # can reach loopback otherwise learns every URL and filename in the queue.
        err = _check_auth(request)
        if err:
            return err
        # Newest first: the console caps its list at twenty rows, and an
        # ascending list showed the twenty oldest and hid everything an
        # operator just enqueued — the list answered "what is old" when it
        # should answer "what is happening".
        # RT-JOBS: lean=True — this response never carries cookies, headers,
        # urls or metadata, and decoding them cost 0.80 s of the 1.5-2.1 s the
        # call was taking at 742 rows (measured: 0.820 s full vs 0.018 s lean).
        # ?limit=n asks for the newest n rows instead of the whole history.
        limit = request.query_params.get("limit")
        # RT-CLIRETRY: `?status=failed` is the row filter that lets a bare shell
        # ask for the dead rows instead of receiving the table to find them
        # (`hub retry --failed`). Absent or blank answers exactly as before.
        only = (request.query_params.get("status") or "").strip() or None
        items = list(reversed(jobs.db.list_items(latest=int(limit), status=only)
                              if limit else jobs.db.list_items(lean=True, status=only)))
        # RT-MOVED: one query for the rows about to be answered, not one per row.
        # The tail asks for fifteen; the console asks for the table, where the
        # GROUP BY over attempts (one row per try) is cheaper than 1252 markers.
        moved = jobs.db.last_attempt_bytes(
            [item.get("itemId") for item in items] if limit else None)
        result = []
        for item in items:
            result.append({
                "itemId": item.get("itemId"),
                "jobId": item.get("jobId"),
                "url": item.get("url"),
                "status": item.get("status"),
                "progress": (round(item.get("bytesDone", 0) / item["bytesTotal"] * 100, 1)
                             if item.get("bytesTotal") else None),
                "bytesDone": int(item.get("bytesDone") or 0),
                "bytesTotal": int(item["bytesTotal"]) if item.get("bytesTotal") is not None else None,
                # RT-MOVED: what the newest recorded try pulled, before the teardown
                # zero. None means no attempt row (a row older than the trail), which
                # is not the same claim as 0 bytes.
                "lastAttemptBytes": moved.get(item.get("itemId")),
                # RT-TINYCOMPLETE: what the bytes actually are — media, manifest,
                # image, empty, media-stub, unknown, or "" (no claim). The hub's
                # `complete` means "the transfer finished", and 137 of the live
                # 507 complete rows landed a manifest, an image, an empty file, a
                # stub container or no signature at all, which no surface said.
                # Read-side only: the status stays complete because a 35-byte GIF
                # is a complete GIF. Cost is one stat + 16-byte read per complete
                # row (150 ms over all 505 measured, 4 ms over a fifteen-row tail
                # page), and non-complete rows pay nothing.
                "landing": (jobs.disk.landing_for(item)
                            if item.get("status") == "complete" else ""),
                "createdAt": item.get("created_at"),
                "updatedAt": item.get("updated_at"),
                # RT-DURATION: the console prints "took 4.2s" from this; the
                # seconds-resolution timestamps beside it cannot answer it.
                "durationMs": item.get("durationMs"),
                # RT-PRESENT: null means "no browser has opened this yet", which is
                # exactly what the queued tally is allowed to count.
                "presentedAt": item.get("presentedAt"),
                "retryAttempt": int(item.get("retryAttempt") or 0),
                # RT-GENMARK: the console shows "retry of <id>" from this. Key
                # present and null is the normal answer — a first-generation row
                # or any row enqueued before SCHEMA_V21 — and the console renders
                # nothing for it, so absence never becomes a phantom line.
                "parentItem": item.get("parentItem"),
                "priority": int(item.get("priority") or 50),
                "finalName": item.get("finalName"),
                "lane": item.get("lane"),
                "errorClass": item.get("errorClass"),
                "errorCode": item.get("errorCode"),
                "executed": bool(item.get("executed")),
                "keyCount": int(item.get("keyCount") or 0),
                "output": item.get("output"),
                "engine": item.get("engine"),
                "segmentsFetched": int(item.get("segmentsFetched") or 0),
                "segmentsSource": item.get("segmentsSource"),
                # RT-API: this whitelist is the console's whole universe, and it
                # had silently fallen behind the UI. route (RT-ROUTE's pill),
                # request (RT-STAMP's hover), pageUrl (RT-PAGE's detail line) and
                # proxy (RT-CLONE's hop) are all read off a row here and none of
                # them were sent, so the live hub could not fill UI three commits
                # had shipped -- the jest suites were answering their own rows.
                "proxy": item.get("proxy"),
                "route": item.get("route"),
                # lean path: the request stamp is the stored JSON string, so no
                # per-row decode happens here; console.js parses it for a hover.
                "request": item.get("request"),
                "pageUrl": item.get("pageUrl")
            })
        return result

    return app
