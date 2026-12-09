"""Batch acquire: parse a list, run items sequentially, log JSONL, summarise.

No parallelism: the hub is a separate lane. This is the CLI's own sequential
loop, one item at a time, continuing past a per-item failure.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class BatchItem:
    raw: str
    url: str


def parse_batch(lines, service_url: str = ""):
    """Parse manifest URLs and service file_id lines.

    Blank lines and ``#`` comments are ignored. A full http(s) URL is used
    as-is. With a service URL (e.g. ``https://host/vl.php?``), a line that
    starts ``file_id=`` is appended verbatim, and a bare token becomes
    ``file_id=<token>``. ``x=.mpd`` is added when the query lacks it.

    Returns ``(items, skipped)`` where skipped is ``(line, reason)`` pairs.
    """
    prefix = service_url.strip()
    if prefix and not prefix.endswith(("?", "&")):
        prefix += "?"

    items: list[BatchItem] = []
    skipped: list[tuple[str, str]] = []
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith(("http://", "https://")):
            items.append(BatchItem(raw=line, url=line))
            continue
        if not prefix:
            skipped.append((line, "not a URL and no batch service URL"))
            continue
        if line.startswith("file_id="):
            url = prefix + line
        else:
            url = prefix + "file_id=" + line
        if "x=" not in url:
            url += "&x=.mpd"
        items.append(BatchItem(raw=line, url=url))
    return items, skipped


def item_output(base: str, index: int) -> str:
    """Per-item output name: ``out-001.mp4`` beside the base path."""
    path = Path(base)
    suffix = path.suffix or ".mp4"
    return str(path.with_name(f"{path.stem}-{index:03d}{suffix}"))


def summarise(total: int, acquired: int, failed: int, skipped: int) -> dict:
    # `ok` is the batch's own verdict: run-jff.ps1 gates its exit code on it,
    # and a missing field reads as null there — failing every successful batch.
    return {"total": total, "acquired": acquired, "failed": failed,
            "skipped": skipped, "ok": failed == 0}


class BatchLog:
    """Append-only JSONL run log. Records are already redacted by the caller."""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._handle = open(self.path, "a", encoding="utf-8")

    def write(self, record: dict) -> None:
        self._handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        self._handle.flush()

    def close(self) -> None:
        self._handle.close()

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()
