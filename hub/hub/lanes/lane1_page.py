"""Lane 1 — page-tapped: receive pushed chunks, stream to disk.

The extension pushes octet-stream chunks via POST /chunk/{itemId}/{index}.
This module is the lane-1 handler logic — the hub writes to .part, acks each
chunk only after flush, and resumes from the durable offset.
"""

from __future__ import annotations

from typing import Any


class Lane1Page:
    name = "page-tapped"

    def __init__(self, disk: Any, jobs: Any, telemetry: Any):
        self.disk = disk
        self.jobs = jobs
        self.telemetry = telemetry

    def handle_chunk(self, itemId: str, index: int, data: bytes) -> dict:
        return self.jobs.ack_chunk(itemId, index, data)
