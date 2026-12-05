"""Crash-resumable crawl state.

A frontier (what is queued) and a visited set (what is settled), in sqlite,
committed per operation. A crash is therefore a pause, not a restart: reopening
the same file yields the same queue in the same order and a visited set that
still holds everything it settled. A ledger for resumable stops (where a halter
quit) rides in the key-value table, so a stopped sweep can start where it
stopped rather than from the top of the address space.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

STATE_ENV_VAR = "SCRAPER_STATE"


def ensure_parent(path: str | Path) -> None:
    """Create a sqlite file's parent directory — ``connect()`` cannot do it itself."""
    Path(path).parent.mkdir(parents=True, exist_ok=True)


SCHEMA = """
CREATE TABLE IF NOT EXISTS frontier (
    url      TEXT PRIMARY KEY,
    host     TEXT NOT NULL,
    depth    INTEGER NOT NULL DEFAULT 0,
    parent   TEXT,
    due_at   REAL NOT NULL,
    added_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS visited (
    url      TEXT PRIMARY KEY,
    host     TEXT NOT NULL,
    kind     TEXT NOT NULL,
    evidence TEXT,
    seen_at  REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS frontier_due ON frontier (due_at, added_at);
CREATE INDEX IF NOT EXISTS visited_host ON visited (host);
"""


@dataclass(frozen=True)
class Queued:
    url: str
    host: str
    depth: int
    parent: str | None
    due_at: float
    added_at: float


class State:
    """Frontier + visited + ledger over one sqlite file."""

    def __init__(self, path: str | Path, clock: Callable[[], float] = time.time) -> None:
        self.path = str(path)
        self.clock = clock
        ensure_parent(self.path)
        self._db = sqlite3.connect(self.path)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=NORMAL")
        self._db.executescript(SCHEMA)
        self._db.commit()

    def close(self) -> None:
        self._db.close()

    def __enter__(self) -> State:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def push(
        self,
        url: str,
        host: str | None = None,
        depth: int = 0,
        parent: str | None = None,
        due_at: float | None = None,
    ) -> bool:
        """Queue a URL. False when it is already settled or already queued."""
        now = self.clock()
        due = now if due_at is None else due_at
        # M-91: the fast-path SELECTs are not the guarantee — the write lock and
        # the PRIMARY KEY are. Inside one transaction the insert takes the write
        # lock, so mark_visited (also one transaction) cannot slip a settle in
        # between check and insert; the visited recheck after the insert closes
        # the other half, and the PK closes the double-queue.
        with self._db:
            try:
                self._db.execute(
                    "INSERT INTO frontier (url, host, depth, parent, due_at, added_at)"
                    " VALUES (?,?,?,?,?,?)",
                    (url, host or _host_of(url), int(depth), parent, due, now),
                )
            except sqlite3.IntegrityError:
                return False
            settled = self._db.execute(
                "SELECT 1 FROM visited WHERE url = ?", (url,)).fetchone()
            if settled:
                self._db.execute("DELETE FROM frontier WHERE url = ?", (url,))
                return False
        return True

    def pending(self, limit: int = 100, host: str | None = None) -> list[Queued]:
        """Queued URLs in the exact order they will be worked."""
        sql = "SELECT url, host, depth, parent, due_at, added_at FROM frontier"
        params: list[object] = []
        if host is not None:
            sql += " WHERE host = ?"
            params.append(host.lower())
        sql += " ORDER BY due_at, added_at, url LIMIT ?"
        params.append(int(limit))
        rows = self._db.execute(sql, params).fetchall()
        return [Queued(*row) for row in rows]

    def mark_visited(self, url: str, kind: str, evidence: str | None = None) -> None:
        """Settle a URL: out of the frontier, into the visited set, in one commit."""
        with self._db:
            self._db.execute("DELETE FROM frontier WHERE url = ?", (url,))
            self._db.execute(
                "INSERT OR REPLACE INTO visited (url, host, kind, evidence, seen_at)"
                " VALUES (?,?,?,?,?)",
                (url, _host_of(url), kind, evidence, self.clock()),
            )

    def is_visited(self, url: str) -> bool:
        row = self._db.execute("SELECT 1 FROM visited WHERE url = ?", (url,)).fetchone()
        return row is not None

    def visited_for_host(self, host: str) -> list[str]:
        rows = self._db.execute(
            "SELECT url FROM visited WHERE host = ? ORDER BY seen_at, url", (host.lower(),)
        ).fetchall()
        return [row[0] for row in rows]

    def counts(self) -> dict[str, int]:
        queued = self._db.execute("SELECT COUNT(*) FROM frontier").fetchone()[0]
        settled = self._db.execute("SELECT COUNT(*) FROM visited").fetchone()[0]
        return {"frontier": int(queued), "visited": int(settled)}

    def kv_set(self, key: str, value: object) -> None:
        self._db.execute(
            "INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?,?,?)",
            (key, json.dumps(value, sort_keys=True, default=str), self.clock()),
        )
        self._db.commit()

    def kv_get(self, key: str, default: object = None) -> object:
        row = self._db.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row[0])
        except (TypeError, ValueError):
            return default

    def kv_all(self, prefix: str = "") -> dict[str, object]:
        rows = self._db.execute(
            "SELECT key, value FROM kv WHERE key LIKE ? ORDER BY key", (f"{prefix}%",)
        ).fetchall()
        out: dict[str, object] = {}
        for key, value in rows:
            try:
                out[key] = json.loads(value)
            except (TypeError, ValueError):
                out[key] = value
        return out


def default_state_path() -> Path:
    """Where state lives unless ``SCRAPER_STATE`` names another file.

    Nothing is created here: only :class:`State` opens the file, so a read-only
    question like ``doctor`` does not leave a state file behind.
    """
    override = os.environ.get(STATE_ENV_VAR)
    if override:
        return Path(override)
    return Path.home() / ".scraper" / "state.sqlite3"


def _host_of(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()
