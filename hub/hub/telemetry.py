"""Telemetry — global monotonic seq, snapshot/deltas, throughput window.

Design doc: hub-design.md §H3 §3b (seq is GLOBAL monotonic for the wire),
§H5 (snapshot on reconnect + deltas seq > lastSeq), §7b (throughput 5s window).
"""

from __future__ import annotations

import asyncio
import json
import time
from collections import deque
from typing import Any, AsyncIterator

# M-38: how often the seq watermark hits the config table.
SEQ_PERSIST_EVERY = 32
# M-40: an SSE connection that goes silent is a dead connection; the stream
# says so with a comment frame before either side notices.
SSE_KEEPALIVE_S = 25


class Telemetry:
    def __init__(self, db: Any):
        self.db = db
        # global monotonic seq — persisted so it survives restarts
        stored = db.config_get("lastSeq") if db else None
        try:
            self._last_seq = int(stored) if stored else 0
        except (TypeError, ValueError):
            self._last_seq = 0
        self._subscribers: list[asyncio.Queue] = []
        self._subscriber_seq: dict[asyncio.Queue, int] = {}
        self._throughput: deque[tuple[float, int]] = deque()  # (ts, bytes)

    # ------------------------------------------------------------ seq

    def next_seq(self) -> int:
        self._last_seq += 1
        # M-38: a seq row per event — chunk acks included — is an fsync storm
        # during a large download. Persist every 32nd event and on graceful
        # shutdown (flush_seq); a hard crash rewinds the persisted seq by at
        # most 31, which reorders nothing the subscribers read by timestamp.
        if self.db and self._last_seq % SEQ_PERSIST_EVERY == 0:
            self.db.config_set("lastSeq", str(self._last_seq))
        return self._last_seq

    def flush_seq(self) -> None:
        if self.db:
            self.db.config_set("lastSeq", str(self._last_seq))

    @property
    def last_seq(self) -> int:
        return self._last_seq

    # ------------------------------------------------------------ throughput

    def record_bytes(self, n: int) -> None:
        self._throughput.append((time.time(), n))
        self._prune_throughput()

    def _prune_throughput(self) -> None:
        cutoff = time.time() - 5.0
        while self._throughput and self._throughput[0][0] < cutoff:
            self._throughput.popleft()

    def throughput_mbps(self) -> float:
        self._prune_throughput()
        total = sum(n for _, n in self._throughput)
        return round(total / 1_000_000 / 5.0, 3)

    # ------------------------------------------------------------ events

    def snapshot(self, jobs: list[dict], items: list[dict]) -> dict:
        seq = self.next_seq()
        return {
            "type": "snapshot",
            "seq": seq,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z",
            "jobs": [
                {
                    "jobId": j["jobId"],
                    "lane": j.get("lane"),
                    "priority": j.get("priority"),
                    "namingHint": j.get("namingHint"),
                    "source": j.get("source"),
                    "downloadRoot": j.get("downloadRoot"),
                    "created_at": j.get("created_at"),
                    "updated_at": j.get("updated_at"),
                    "items": [self._item_view(it) for it in items if it["jobId"] == j["jobId"]],
                }
                for j in jobs
            ],
        }

    def _item_view(self, it: dict) -> dict:
        return {
            "itemId": it["itemId"],
            "jobId": it["jobId"],
            "state": it["status"],
            "bytesDone": it.get("bytesDone", 0),
            "bytesTotal": it.get("bytesTotal"),
            "finalName": it.get("finalName"),
            "checksum": it.get("checksum"),
            "errorClass": it.get("errorClass"),
            "errorCode": it.get("errorCode"),
            "retryAttempt": it.get("retryAttempt", 0),
            "lane": it.get("lane"),
            "engine": it.get("engine"),
            "executed": bool(it.get("executed")),
            "keyCount": int(it.get("keyCount") or 0),
            "output": it.get("output"),
            "segmentsFetched": int(it.get("segmentsFetched") or 0),
            "segmentsSource": it.get("segmentsSource"),
            "created_at": it.get("created_at"),
            "updated_at": it.get("updated_at"),
        }

    def emit(self, event: dict) -> dict:
        """Attaches a global seq and publishes to SSE subscribers."""
        seq = self.next_seq()
        event = {**event, "seq": seq}
        for q in list(self._subscribers):
            previous = self._subscriber_seq.get(q, seq - 1)
            try:
                q.put_nowait(event)
                self._subscriber_seq[q] = seq
            except asyncio.QueueFull:
                # A full queue cannot accept the gap mark either. Drain the
                # pending events and replace them with one explicit range; the
                # oldest discarded seq is the true start, not the current seq.
                dropped: list[int] = []
                while True:
                    try:
                        pending = q.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    pending_seq = pending.get("seq") if isinstance(pending, dict) else None
                    if isinstance(pending_seq, int):
                        dropped.append(pending_seq)
                first_missed = min(dropped) if dropped else previous + 1
                try:
                    q.put_nowait({
                        "type": "telemetry-gap",
                        "seq": seq,
                        "previous": previous,
                        "from": first_missed,
                        "gap": True,
                    })
                    self._subscriber_seq[q] = seq
                except asyncio.QueueFull:
                    pass
        return event

    # ------------------------------------------------------------ subscriptions

    def subscribe(self, maxsize: int = 100) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=maxsize)
        self._subscribers.append(q)
        self._subscriber_seq[q] = self._last_seq
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        if q in self._subscribers:
            self._subscribers.remove(q)
        self._subscriber_seq.pop(q, None)

    async def event_stream(self, snapshot: dict, disconnected=None) -> AsyncIterator[str]:
        """SSE generator — yields the snapshot then every emitted delta.

        M-86: `disconnected` is the request's is_disconnected() callable. A dead
        client surfaces at the next yield; a stalled one — alive, accepting,
        never reading — is caught at the keepalive tick, so an idle connection
        holds its queue for at most one keepalive interval instead of forever.
        """
        q = self.subscribe()
        try:
            yield self._sse("snapshot", snapshot)
            while True:
                try:
                    event = await asyncio.wait_for(q.get(), timeout=SSE_KEEPALIVE_S)
                except asyncio.TimeoutError:
                    if disconnected is not None and await disconnected():
                        break
                    yield ": keepalive\n\n"
                    continue
                if disconnected is not None and await disconnected():
                    break
                yield self._sse(event.get("type", "status"), event)
        finally:
            self.unsubscribe(q)

    def _sse(self, event_type: str, data: dict) -> str:
        return f"event: {event_type}\ndata: {json.dumps(data)}\n\n"
