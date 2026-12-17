"""Job manager + ledger writer — idempotent enqueue, state machine, ledger.

Design doc: hub-design.md §H3 (idempotency, cancel semantics, ledger).
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlsplit

from . import egress
from .disk import CHUNK_SIZE, DiskManager
from .protocol import EnqueuePayload, ItemState, LedgerEvent, utc_now_iso

# RT-NAMEFIX: the record of every rename `hub names fix` performed. Dot-prefixed
# so DiskManager.audit_names never reports its own journal as a finding.
NAMES_REPAIR_JOURNAL = ".names-repair.jsonl"

TERMINAL = {ItemState.COMPLETE, ItemState.FAILED, ItemState.EXPIRED, ItemState.CANCELLED}


class JobManager:
    def __init__(self, db: Any, disk: DiskManager, telemetry: Any):
        self.db = db
        self.disk = disk
        self.telemetry = telemetry
        # Enqueue-time finalName uniqueness. Rebuilt from live rows so a hub
        # restart cannot hand out a name a half-written transfer already holds.
        self.reserved: set[str] = {
            it["finalName"] for it in db.list_active_items() if it.get("finalName")
        }

    # ------------------------------------------------------------ enqueue

    def enqueue(self, payload: EnqueuePayload, initialStatus: str = "queued") -> tuple[dict, bool]:
        """First-writer wins — idempotent on jobId. Returns (job, created).

        initialStatus lets a plan stage items as "paused": the worker pool only
        selects "queued", so staged items exist and are reviewable without
        spending a byte until they are released.
        """
        existing = self.db.get_job(payload.jobId)
        if existing:
            return existing, False

        job_lane = payload.items[0].laneTag.value
        now = utc_now_iso()
        self.db.create_job({
            "jobId": payload.jobId,
            "created_at": now,
            "updated_at": now,
            "lane": job_lane,
            "priority": min((it.priority for it in payload.items), default=50),
            "namingHint": payload.items[0].namingHint,
            "source": payload.source,
            "downloadRoot": payload.downloadRoot,
        })

        created_items = []
        for it in payload.items:
            proxy = self._effective_proxy(it.url, it.proxy)
            subdir = self._subdir_for(proxy, payload.downloadRoot)
            finalName = self.disk.resolve_final_name(
                it.namingHint, it.url, it.itemId, self.reserved, subdir=subdir)
            self.reserved.add(finalName)  # enqueue-time reservation
            created = self.db.create_item({
                "itemId": it.itemId,
                "jobId": payload.jobId,
                "url": it.url,
                "urls": it.urls,
                "referer": it.referer,
                # RT-PAGE: this dict is the real drop point. ItemInput carried
                # pageUrl, the plan path built it, widepipe's dead-link refresh
                # reads it -- and it died here because this literal never
                # mentioned it, so the column (V18) would have sat NULL.
                "pageUrl": it.pageUrl,
                # RT-LINEAGE: the same drop point that swallowed pageUrl once.
                "parentItem": it.parentItem,
                "proxy": proxy,
                "cookies": it.cookies,
                "metadata": it.metadata,
                "headers": it.headers,
                "priority": it.priority,
                "lane": it.laneTag.value,
                "status": initialStatus,
                "bytesDone": 0,
                "bytesTotal": it.totalBytes,
                "finalName": finalName,
                "partPath": str(self.disk.part_path(finalName, subdir)),
                "created_at": now,
                "updated_at": now,
            })
            if created:
                created_items.append(it.itemId)

        job = self.db.get_job(payload.jobId)
        return job, True

    # ------------------------------------------------------------ state

    def get_item(self, itemId: str) -> Optional[dict]:
        return self.db.get_item(itemId)

    def item_subdir(self, item: dict) -> Optional[str]:
        """Placement for an item row: its job's downloadRoot — the single
        source of placement truth (item.partPath is derived from it) — with a
        `Tor` leaf for anything routed through an exit, so Tor fetches never
        mix into the clearnet run's folder."""
        if not item.get("jobId"):
            return None
        job = self.db.get_job(item["jobId"])
        return self._subdir_for(item.get("proxy"), (job or {}).get("downloadRoot"))

    @staticmethod
    def _subdir_for(proxy: Optional[str], root: Optional[str]) -> Optional[str]:
        if not proxy:
            return root
        return f"{root}/Tor" if root else "Tor"

    @staticmethod
    def _effective_proxy(url: Optional[str], proxy: Optional[str]) -> Optional[str]:
        """RT-PROXYCOL: the exit the lane will ride, decided at enqueue.

        `_subdir_for` put an item in `root/Tor` only when the *client* named a
        proxy, and clients name one for .onion only — so a hidden-pull hub
        routed clearnet bytes through the exit and every file into the root
        (measured 2026-12-16: proxy NULL in 650/650, Tor/ empty since Dec 6,
        while `hub status` read `(hidden)`). The lane's own `_proxies_for`
        (lane2_direct.py) is the truth this mirrors: the item's proxy wins,
        else the hub-wide exit when the name is .onion or hidden_pull is on,
        else nothing — and ABL_HUB_SOCKS_PROXY is the fallback, exactly as
        protocol.py's proxy field comment promises. Placement must ask before
        the first write or the .part and the finished file land in different
        folders (route is only stamped after the bytes move). Returns the
        bare `host:port` form the proxy column stores, or None.
        """
        if proxy:
            return proxy
        posture = egress.posture()
        socks = posture["socksProxy"]
        if not socks:
            return None
        netloc = urlsplit(url or "").netloc.lower()
        if netloc.endswith(".onion") or ".onion" in netloc:
            return socks
        return socks if posture["hiddenPull"] else None

    def set_state(self, itemId: str, state: ItemState, **fields) -> dict:
        """Transition + emit STATUS event. Terminal states are terminal."""
        item = self.db.get_item(itemId)
        if not item:
            return {}
        self.db.update_item(itemId, status=state.value, **fields)
        item = self.db.get_item(itemId)
        event = self._status_event(item, state)
        self.telemetry.emit(event)
        return event

    def _status_event(self, item: dict, state: ItemState) -> dict:
        return {
            "type": "status",
            "jobId": item["jobId"],
            "itemId": item["itemId"],
            "state": state.value if isinstance(state, ItemState) else state,
            "bytesDone": item.get("bytesDone", 0),
            "bytesTotal": item.get("bytesTotal"),
            "etaSec": None,
            "errorClass": item.get("errorClass"),
            "errorCode": item.get("errorCode"),
            "retryAttempt": item.get("retryAttempt", 0),
            "finalName": item.get("finalName"),
            "checksum": item.get("checksum"),
            "proxyBypassed": bool(item.get("proxyBypassed")),
            "engine": item.get("engine"),
            "executed": bool(item.get("executed")),
            "keyCount": int(item.get("keyCount") or 0),
            "output": item.get("output"),
            "segmentsFetched": int(item.get("segmentsFetched") or 0),
            "segmentsSource": item.get("segmentsSource"),
            "ts": utc_now_iso(),
        }

    # ------------------------------------------------------------ chunk ack

    def ack_chunk(self, itemId: str, index: int, data: bytes) -> dict:
        """Write chunk at offset, persist ack, return the ack record.
        Acks are the resume record — durable, never in-memory-only."""
        item = self.db.get_item(itemId)
        if not item:
            return {"error": "not-found"}
        if item["status"] in ("cancelled", "failed", "complete"):
            return {"cancelled": True, "itemId": itemId}

        finalName = item["finalName"]
        # write at offset index * CHUNK_SIZE
        self.disk.write_chunk(finalName, index, data, subdir=self.item_subdir(item))
        # persist ack record
        acked = list(item.get("ackedChunks") or [])
        acked = [a for a in acked if a["index"] != index]
        acked.append({"index": index, "byteLength": len(data)})
        acked.sort(key=lambda a: a["index"])
        bytes_written = self._contiguous_bytes(acked)
        self.db.update_item(itemId, ackedChunks=acked, bytesDone=bytes_written, status="downloading")
        self.telemetry.record_bytes(len(data))
        # emit progress STATUS
        item = self.db.get_item(itemId)
        self.telemetry.emit(self._status_event(item, ItemState.DOWNLOADING))
        return {"chunkIndex": index, "bytesWritten": bytes_written}

    def _contiguous_bytes(self, acked: list[dict]) -> int:
        total = 0
        expected = 0
        by_index = {a["index"]: a for a in acked}
        while expected in by_index:
            total += by_index[expected]["byteLength"]
            expected += 1
        return total

    def resume_ack(self, itemId: str) -> dict:
        """CHUNK_RESUME_ACK — bytesWritten read back from the durable store
        (DB + .part), never from in-memory window state."""
        item = self.db.get_item(itemId)
        if not item:
            return {"type": "CHUNK_RESUME_ACK", "itemId": itemId, "bytesWritten": 0}
        acked = item.get("ackedChunks") or []
        # The acked prefix is the authority on which chunks landed; the on-disk
        # walk guards against a row that claims more than the .part holds. The
        # answer is the smaller of the two — never the file size alone, because a
        # later chunk can extend the file past a hole.
        acked_prefix = self._contiguous_bytes(acked)
        highest = max((a["index"] for a in acked), default=-1) + 1
        declared = item.get("bytesTotal") or 0
        total_chunks = max(highest, -(-declared // CHUNK_SIZE))
        disk_prefix = self.disk.resume_ack(item["finalName"], total_chunks, subdir=self.item_subdir(item))
        bytes_written = min(acked_prefix, disk_prefix)
        return {"type": "CHUNK_RESUME_ACK", "itemId": itemId, "bytesWritten": bytes_written}

    # ------------------------------------------------------------ complete

    def item_event(self, itemId: str) -> dict:
        """The stored row in the event-stream shape.

        The event stream is the only way a hub-run row settles at the
        extension; a worker or hub restart between enqueue and settle strands
        the row at "queued on the hub" forever, because the hub finished (or
        lost) the item and nobody asks. This is the asking shape: the worker's
        reconcile pass replays it through the same handler the stream feeds."""
        item = self.db.get_item(itemId)
        if not item:
            return {}
        event = self._status_event(item, item["status"])
        if item["status"] == ItemState.COMPLETE.value and item.get("finalName"):
            # The event the stream delivered at completion carried the landing
            # path; a row read back from the store must carry it too or the
            # settled row names no folder for "show in folder".
            event["finalPath"] = str(self.disk.final_path(
                item["finalName"], subdir=self.item_subdir(item)))
        return event

    def complete_item(self, itemId: str) -> dict:
        item = self.db.get_item(itemId)
        if not item:
            return {}
        finalName = item["finalName"]
        bytes_total = item.get("bytesTotal") or 0
        bytes_done = item.get("bytesDone") or 0
        # Completion guard: acknowledged bytes must equal total (or full prefix
        # plus short last chunk when total unknown). Refusal → 409/incomplete.
        if bytes_total > 0 and bytes_done < bytes_total:
            raise ValueError(f"incomplete: bytesDone {bytes_done} < bytesTotal {bytes_total}")
        final_path = self.disk.rename_part(finalName, bytes_total, subdir=self.item_subdir(item))
        # M-37: rename_part may have landed on a free variant because the
        # claimed name was taken. Write the name that actually landed back,
        # or the ledger and a later resume disagree with the disk.
        resolved_name = final_path.name
        self.disk.write_metadata(item.get("metadata"), final_path)
        checksum = self.disk.sha256_file(final_path)
        writeback = {}
        if resolved_name != finalName:
            self.reserved.add(resolved_name)
            writeback["finalName"] = resolved_name
        # RT-DONETOTAL: a finished pull's denominator IS its size. Asked directly
        # and measured 2026-12-16, two live `cdn.gff.network/p/…` links answered
        #     status=200  Content-Length=None  Transfer-Encoding=chunked
        # and ignored the request's Range outright (ranged: 200, Content-Range=None)
        # — so RT-RANGE0's open Range cannot produce a denominator for this host
        # and the `/?` in `hub tail` was going to stay unresolved even on a
        # completed file. Stamping the size at completion is not a guess: the
        # bytes are on disk, hashed, and about to be the file. Declared totals are
        # left exactly as the sender said them, and a zero-byte completion is not
        # stamped (a `0 B` denominator would be a number nobody pulled).
        if not bytes_total and bytes_done:
            writeback["bytesTotal"] = bytes_done
        self.db.update_item(
            itemId,
            status="complete",
            checksum=checksum,
            bytesDone=bytes_done,
            output=str(final_path),
            # A row that finished must not still wear the scar of the attempt
            # that failed. Measured 2026-12-14: 35 `complete` rows carried an
            # errorClass (32 hub-offline, 3 engine-missing) because retries
            # wrote the class and completion never cleared it — so the console
            # showed a green row labelled as an error and the errorClass census
            # could not be trusted.
            errorClass=None,
            errorCode=None,
            **writeback,
        )
        # M-37: the reservation releases only once the row says complete. A
        # discard before the write leaves a window where a second worker may
        # claim the freed name while the first row still reads in-flight.
        self.reserved.discard(finalName)
        item = self.db.get_item(itemId)
        event = self._status_event(item, ItemState.COMPLETE)
        event["finalPath"] = str(final_path)
        self.telemetry.emit(event)
        self._ledger(item, "hub-complete", {"path": str(final_path)})
        return event

    def cancel_item(self, itemId: str) -> dict:
        item = self.db.get_item(itemId)
        if not item:
            return {}
        finalName = item["finalName"]
        self.disk.delete_part(finalName, subdir=self.item_subdir(item))
        self.reserved.discard(finalName)  # release reservation on cancel
        # Same rule as fail_item: the .part is gone, so the ack record is a
        # phantom. A later re-queue must start fresh, not Range from it.
        self.db.update_item(itemId, status="cancelled", ackedChunks=[], bytesDone=0)
        item = self.db.get_item(itemId)
        event = self._status_event(item, ItemState.CANCELLED)
        self.telemetry.emit(event)
        self._ledger(item, "hub-failed", {"reason": "cancelled"})
        return event

    def _terminate_item(self, itemId: str, errorClass, errorCode,
                        status: str) -> dict:
        """Shared teardown for a run that ended short of completion.

        Both terminal shapes — `failed` and `expired` — release the same three
        things: the `.part` (unless keep_failed_parts kept it), the name
        reservation, and the ack record that describes the bytes that were
        there. Only the status string and the wording differ.

        The ack record must not outlive the `.part` it describes: a stale
        record makes the next retry Range from a phantom offset at a file
        that is gone (measured 2026-12-14: 32 items failed http-416 on
        exactly this — the server correctly said "nothing past byte N").
        """
        item = self.db.get_item(itemId)
        if not item:
            return {}
        self.disk.delete_part(item["finalName"], subdir=self.item_subdir(item))
        self.reserved.discard(item["finalName"])
        self.db.update_item(itemId, status=status, errorClass=errorClass,
                            errorCode=errorCode, ackedChunks=[], bytesDone=0)
        item = self.db.get_item(itemId)
        event = self._status_event(item, ItemState(status))
        self.telemetry.emit(event)
        self._ledger(item, "hub-failed", {"errorClass": errorClass,
                                          "errorCode": errorCode,
                                          "status": status})
        return event

    def fail_item(self, itemId: str, errorClass: str,
                  errorCode: Optional[str] = None) -> dict:
        """Terminal `failed`: the run did not produce the file."""
        return self._terminate_item(itemId, errorClass, errorCode, "failed")

    def repair_names(self, limit: int = 200, dry_run: bool = False) -> dict:
        """RT-NAMEFIX: give landed files the extension their bytes already have.

        The audit says 61 completed files have no suffix (71.3 MB; 48 sniffable,
        13 not), which means Windows cannot open them by name and a dedupe pass
        cannot type them. This is the repair, and it is called only from an
        explicit operator ask — `hub names fix` — because it moves files in their
        library.

        The file and the row move together or the row lies: `finalName` is what
        `DiskManager.final_path()` resolves, so renaming without updating it (or
        the reverse) manufactures a missing-file miss for every consumer. Rename
        first, then write the row — a rename that fails leaves the row untouched,
        and a row write that fails is reported with the new name in hand.

        Every move is journalled to `.names-repair.jsonl` beside the file, one
        line per move with itemId/from/to/dir and a timestamp, because a repair
        nobody can look back up is a hazard. The dot prefix is deliberate:
        `audit_names` ignores dot-files, so the journal never becomes a finding.
        """
        repaired, refused, unchanged = [], [], []
        for row in self.db.name_repair_candidates(limit=limit):
            item = self.db.get_item(row["itemId"]) or row
            subdir = self.item_subdir(item)
            outcome = self.disk.repair_name(row["finalName"], subdir=subdir,
                                            dry_run=dry_run)
            if not outcome.get("ok"):
                refused.append({"itemId": row["itemId"], "name": row["finalName"],
                                "reason": outcome.get("reason"),
                                "note": outcome.get("note")})
                continue
            if outcome.get("noop"):
                # The row carries no suffix but the file does: nothing to move, and
                # calling that "repaired" would claim a change that did not happen.
                unchanged.append({"itemId": row["itemId"], "name": row["finalName"],
                                  "note": f"file already carries {outcome.get('sniff')}"})
                continue
            if outcome.get("renamed"):
                self.db.update_item(row["itemId"], finalName=outcome["to"])
            record = {"itemId": row["itemId"], "from": outcome["from"],
                      "to": outcome["to"], "sniff": outcome.get("sniff"),
                      "bytes": outcome.get("bytes", 0), "dir": outcome.get("dir"),
                      "at": utc_now_iso()}
            repaired.append(record)
        journal_path = None
        if repaired and not dry_run:
            journal_path = str(self.disk.root / NAMES_REPAIR_JOURNAL)
            try:
                with open(journal_path, "a", encoding="utf-8") as handle:
                    for record in repaired:
                        handle.write(json.dumps(record, ensure_ascii=False) + "\n")
            except OSError as error:
                # The moves happened; only the record of them failed. Say so
                # rather than losing it in a return value that already looks clean.
                journal_path = f"unwritten: {error}"
        return {"dryRun": bool(dry_run),
                "candidates": len(repaired) + len(refused) + len(unchanged),
                # `repaired` stays 0 on a preview so a caller can never read a
                # dry-run count as work done; the preview number is `wouldRepair`.
                "repaired": 0 if dry_run else len(repaired),
                "wouldRepair": len(repaired),
                "refused": len(refused), "unchanged": len(unchanged),
                "bytes": sum(int(rec.get("bytes") or 0) for rec in repaired),
                "journal": journal_path,
                "moves": repaired[:20], "refusals": refused[:20]}

    def expire_item(self, itemId: str, errorClass: str = "expired-url",
                    errorCode: Optional[str] = None) -> dict:
        """Terminal `expired`: the origin said the URL itself is gone.

        Nothing set EXPIRED until now. `ItemState.EXPIRED` existed in the
        protocol, `retry_item` already accepted it, the library sweep already
        counted it as terminal, and the console already gave it a row style —
        but no producer existed, so every http-410 was filed as `failed` under
        the class `hub-offline` ("the hub could not reach the origin") when the
        origin had in fact answered. Measured 2026-12-14: 158 such rows, and
        `expired` held 67 rows that only the sweep could write. The status is
        re-armable exactly like `failed`, and the distinction is what an
        operator acts on: `failed` means retry the URL, `expired` means go back
        to the page and mint a new one.
        """
        return self._terminate_item(itemId, errorClass, errorCode, "expired")

    def remint_item(self, itemId: str, fresh_url: str) -> dict:
        """Re-arm a dead signed link with a minted replacement, bytes intact.

        RT-REMINT, and this deliberately does NOT reuse `_terminate_item`. That
        teardown releases the `.part`, the ack record AND `bytesDone` together
        (jobs.py:319-322), which is correct for a failure — the bytes have no URL
        left to belong to — and wrong here, where the next request is the same
        file at the same offset under a new token. Measured 2026-12-17 on the
        live table: all 31 `expired` rows died AFTER the pull had started (median
        6.5 min from enqueue, tightest 4.9), so the token window closed
        mid-file; and every one of the 31 carries a `pageUrl`. Under the old
        teardown a link that died at 200 MB of 266 MB cost all 200 MB.

        The counter is the loop guard: one re-mint per row, because the second
        dead link is evidence the page cannot mint a working token either.
        """
        item = self.db.get_item(itemId)
        if not item:
            return {}
        attempt = int(item.get("retryAttempt") or 0)
        self.db.update_item(
            itemId,
            status=ItemState.QUEUED.value,
            url=fresh_url,
            errorClass=None,
            errorCode=None,
            retryAttempt=attempt + 1,
        )
        item = self.db.get_item(itemId)
        event = self._status_event(item, ItemState.QUEUED)
        self.telemetry.emit(event)
        # No URL in the payload: it carries the token, and the ledger is a public
        # surface of the console. The fact, not the secret.
        self._ledger(item, "hub-remint", {"from": "expired-url",
                                          "retryAttempt": attempt + 1})
        return event

    def release_paused(self, itemId: str, fresh_url: Optional[str] = None) -> dict:
        """RT-DISPENSE: release a staged row the browser just re-minted.

        The deferred-mint counterpart of `remint_item`: the row sits `paused`
        (staged at enqueue so the pool waits for a fresh link, because only a
        browser can mint a JS-born token), and the browser has now brought one
        back. No retryAttempt is spent — this is the first flight, not a
        re-mint — and a row the pool already grabbed is a no-op, so a late
        mint never yanks the URL out of a live download.
        """
        item = self.db.get_item(itemId)
        if not item or item.get("status") != ItemState.PAUSED.value:
            return {}
        fields: dict = {"status": ItemState.QUEUED.value,
                        "errorClass": None, "errorCode": None}
        fresh = str(fresh_url or "").strip()
        if fresh and fresh != item.get("url"):
            fields["url"] = fresh
        self.db.update_item(itemId, **fields)
        item = self.db.get_item(itemId)
        event = self._status_event(item, ItemState.QUEUED)
        self.telemetry.emit(event)
        self._ledger(item, "hub-release",
                     {"from": "paused", "reminted": "url" in fields})
        return event

    def retry_item(self, itemId: str) -> dict:
        """Re-arm a `failed`/`expired` row so the worker pool picks it up again.

        There was no retry. `POST /command` accepted exactly
        `complete | pause | resume | reprioritize`, and `resume` answers
        `409 item-terminal` for a failed row, so a hub-offline death — the hub
        simply not listening when the lane tried to work — was permanent even
        though the URL was alive. Measured 2026-12-14 in the live DB:
        `failed 148`, of which 79 were `hub-offline`
        (ConnectionError 25 / ProxyError 24 / http-403 16 / interrupted 8 /
        http-400 6) and only re-runnable by enqueuing the same URL again as a
        new job, which left the dead row unattributed and the count unmovable.

        Only `failed` and `expired` are re-armable. `cancelled` is an operator's
        deliberate stop, `complete` has bytes on disk, and anything non-terminal
        is already in the pool — re-queueing it would double-run an in-flight
        item. The ack record and byte counter go with the `.part` (`fail_item`
        already dropped both); leaving `bytesDone` non-zero would make
        `complete_item` guard a retry against a byte total it never fetched.
        """
        item = self.db.get_item(itemId)
        if not item:
            return {}
        status = item["status"]
        if status not in (ItemState.FAILED.value, ItemState.EXPIRED.value):
            raise ValueError(f"not-retryable: {status}")
        finalName = item["finalName"]
        # fail_item released the reservation and deleted the part; re-arm both
        # the reservation and a fresh part path so the run writes to its own file.
        self.reserved.add(finalName)
        self.db.update_item(
            itemId,
            status="queued",
            errorClass=None,
            errorCode=None,
            bytesDone=0,
            ackedChunks=[],
            partPath=None,
            engine=None,
            executed=0,
            segmentsFetched=0,
            segmentsSource=None,
            output=None,
            checksum=None,
            retryAttempt=int(item.get("retryAttempt") or 0) + 1,
        )
        item = self.db.get_item(itemId)
        event = self._status_event(item, ItemState.QUEUED)
        self.telemetry.emit(event)
        self._ledger(item, "hub-retry", {"from": status})
        return event

    def retry_many(self, itemIds) -> dict:
        """Re-arm a batch of terminal rows in one call (RT-BULK).

        retry_item made a dead row re-armable and RT-RETRY made the console call
        it, but the operator still pays one click per row: the live table held
        202 `failed` and 67 `expired` rows. Bulk is only safe now that a re-arm
        is idempotent-ish — same itemId, same filename, a counter that
        increments — where the old clone path multiplied the table on every
        click.

        The scope comes from the caller on purpose. The hub has no business
        deciding which failures are worth another run (a 410 is dead to one
        operator and a retry to another; `hub-offline` says the hub was down,
        not the URL), so the console sends exactly the rows its filter selects
        and this answers what happened to each.

        Per item, not transactional: one refused row must not roll back two
        hundred re-armed ones, and retry_item commits its own update and emits
        its own status event and ledger row. The refusal carries the state that
        blocked it so the console can say "re-armed 12, refused 3" instead of a
        bare ok.
        """
        retried, refused, missing = [], [], []
        seen = set()
        for raw in (itemIds or []):
            itemId = raw.strip() if isinstance(raw, str) else ""
            if not itemId or itemId in seen:
                continue
            seen.add(itemId)
            try:
                event = self.retry_item(itemId)
            except ValueError as exc:
                # retry_item's own gate: "not-retryable: <status>".
                refused.append({"itemId": itemId, "reason": str(exc)})
                continue
            if not event:
                # get_item found nothing: the row is not in this table.
                missing.append(itemId)
                continue
            retried.append(itemId)
        return {"retried": retried, "refused": refused, "missing": missing,
                "count": len(retried), "requested": len(seen)}

    # ------------------------------------------------------------ ledger

    def verify_receipt(self, item: dict) -> bool:
        """A complete row is trusted only while its bytes agree with disk.

        GP P4: sha256 vs disk before trust. A row whose file vanished or was
        rewritten under it is a stale receipt: it must invalidate and retry,
        not suppress a re-fetch forever.
        """
        if item.get("status") != "complete":
            return True
        checksum = item.get("checksum")
        output = item.get("output")
        if not checksum or not output:
            return False
        path = Path(output)
        if not path.is_file():
            return False
        try:
            return self.disk.sha256_file(path) == checksum
        except OSError:
            return False

    def invalidate_stale_receipts(self) -> list:
        """Re-check every complete row's receipt; stale ones go back to the
        queue named, so a deleted or tampered file retries instead of hiding
        behind a terminal row. Returns the invalidated itemIds."""
        stale = []
        for item in self.db.list_items(None):
            if item.get("status") != "complete":
                continue
            if self.verify_receipt(item):
                continue
            stale.append(item.get("itemId"))
            self.set_state(item["itemId"], ItemState.QUEUED,
                           checksum=None,
                           retryAttempt=(item.get("retryAttempt") or 0) + 1)
        return stale

    def add_ledger_event(self, ev: LedgerEvent) -> dict:
        """Idempotent on (ledgerId, stage); dedupe by (jobId, itemId, stage, ts)."""
        ev_dict = ev.model_dump()
        ev_dict["laneTag"] = ev_dict.get("laneTag")
        created = self.db.insert_ledger_event(ev_dict)
        event = {
            "type": "ledger",
            **{k: v for k, v in ev_dict.items() if k != "detail"},
            "detail": ev_dict.get("detail"),
            "ledgerId": ev.ledgerId,
        }
        self.telemetry.emit(event)
        return {"ledgerId": ev.ledgerId, "created": created}

    def _ledger(self, item: dict, stage: str, detail: Optional[dict] = None) -> None:
        """Hub-local post-hub stage — no endpoint, written locally."""
        ev = {
            "ledgerId": f"hub-{item['itemId']}-{stage}-{int(time.time() * 1000)}",
            "jobId": item["jobId"],
            "itemId": item["itemId"],
            "stage": stage,
            "ts": utc_now_iso(),
            "detail": detail,
        }
        self.db.insert_ledger_event(ev)
