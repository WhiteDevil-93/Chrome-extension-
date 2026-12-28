"""The dedup index: what this machine has already seen, and for how long.

Discovery is repeatable, which makes it noisy: run a gallery twice and the same
forty assets come back with freshly minted tokens each time. Without an index
the handoff re-lists them and the acquisition pipeline re-fetches them, so the
second run costs more than the first and the library fills with ``(1)`` files.

Two keys, because there are two questions:

* **canonical URL** — "did we already describe this asset?" Signed URLs keep
  their whole query (see :func:`scraper.posture.sig_refresh.canonical_url`): a
  signed URL and its stripped twin are not the same fetchable thing, and folding
  them is how an index claims credit for a file it cannot open.
* **content hash** — "did we already get these bytes?", which survives a CDN
  moving an asset between paths and a token rotating inside the same one.

Entries expire. The extension learned this the hard way (``recentDownloads`` in
``background.js``): an index with no TTL is a permanent "no" whose evidence was
one failed relocate, so every entry carries an artefact — size and path — beside
its status, and :meth:`DedupStore.known` will not report a hit for an entry that
only claims a status. ``prune`` drops expired rows and trims the oldest beyond
:attr:`DedupStore.LIMIT`, mirroring the cap that stopped the extension's index
evicting the assets that were actually in the library.
"""

from __future__ import annotations

import hashlib
import os
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from ..core.state import default_state_path, ensure_parent
from ..posture.sig_refresh import canonical_url
from .manifest_writer import AcquisitionItem

__all__ = [
    "COMPLETE",
    "FAILED",
    "QUEUED",
    "DedupStore",
    "Entry",
    "default_dedup_path",
    "item_entry",
]

COMPLETE = "complete"
QUEUED = "queued"
FAILED = "failed"

# Statuses that mean "these bytes are on this machine", which is the only claim
# worth skipping a discovery for.
ARTIFACT_STATUSES = (COMPLETE,)

DAY = 86400.0

#: Sibling of the state file, because they are the same kind of thing: a durable
#: memory of what this machine has already done. ``SCRAPER_STATE`` pointing at a
#: test's temporary file moves the index with it, which is what keeps a CLI test
#: from inheriting another test's memory.
DEDUP_ENV_VAR = "SCRAPER_DEDUP"

SCHEMA = """
CREATE TABLE IF NOT EXISTS dedup (
    key      TEXT PRIMARY KEY,
    url      TEXT NOT NULL,
    kind     TEXT NOT NULL DEFAULT 'url',
    hash     TEXT,
    size     INTEGER,
    path     TEXT,
    status   TEXT NOT NULL,
    seen_at  REAL NOT NULL,
    expires_at REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS dedup_hash ON dedup (hash) WHERE hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS dedup_seen ON dedup (seen_at);
CREATE INDEX IF NOT EXISTS dedup_expires ON dedup (expires_at);
"""


@dataclass(frozen=True)
class Entry:
    """One remembered asset. ``size`` and ``path`` are the evidence, not a status."""

    key: str
    url: str
    kind: str
    hash: str | None
    size: int | None
    path: str | None
    status: str
    seen_at: float
    expires_at: float

    @property
    def has_artifact(self) -> bool:
        return self.status in ARTIFACT_STATUSES and bool(self.size) and bool(self.path)

    def log_fields(self) -> dict[str, object]:
        return {"key": self.key, "status": self.status, "kind": self.kind}


class DedupStore:
    """SQLite index of known assets, keyed by canonical URL and content hash."""

    LIMIT = 5000
    DEFAULT_TTL_DAYS = 90.0

    def __init__(
        self,
        path: str | Path,
        *,
        ttl_days: float = DEFAULT_TTL_DAYS,
        limit: int = LIMIT,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.path = str(path)
        self.ttl = max(0.0, float(ttl_days)) * DAY
        self.limit = max(1, int(limit))
        self.clock = clock
        ensure_parent(self.path)
        self._db = sqlite3.connect(self.path)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.executescript(SCHEMA)
        self._db.commit()

    def close(self) -> None:
        self._db.close()

    def __enter__(self) -> DedupStore:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # -- writing ----------------------------------------------------------

    def remember(
        self,
        url: str,
        *,
        content_hash: str | None = None,
        size: int | None = None,
        path: str | None = None,
        status: str = QUEUED,
    ) -> Entry:
        """Record what we know about one asset. Re-remembering refreshes the TTL.

        A hash arriving for a URL already stored under a different key updates
        the same row's hash index rather than duplicating the asset, because the
        bytes are the fact and the URL is one way of pointing at them.

        ``complete`` is only recorded when the caller points at bytes. A status no
        read will ever honour is not a weaker claim, it is a false one, and the row
        outlives whatever was meant by it — so the weaker truth is stored instead
        and handed back for the caller to report.
        """
        key = canonical_url(url)
        now = self.clock()
        expires = now + self.ttl
        if status in ARTIFACT_STATUSES and not (size and path):
            status = QUEUED
        existing_hash = self._db.execute(
            "SELECT 1 FROM dedup WHERE hash = ? AND key <> ?", (content_hash, key)
        ).fetchone() if content_hash else None
        if existing_hash is not None:
            # The bytes are already filed under another URL: record this URL as
            # an alias, and leave the hash on the original row. Two rows claiming
            # one hash would make "do we have these bytes?" answerable twice, with
            # the artefact behind only one of them.
            self._db.execute(
                "INSERT OR REPLACE INTO dedup"
                " (key, url, kind, hash, size, path, status, seen_at, expires_at)"
                " VALUES (?,?,?,?,?,?,?,?,?)",
                (key, url, "alias", None, size, path, status, now, expires),
            )
        else:
            self._db.execute(
                "INSERT OR REPLACE INTO dedup"
                " (key, url, kind, hash, size, path, status, seen_at, expires_at)"
                " VALUES (?,?,?,?,?,?,?,?,?)",
                (key, url, "url", content_hash, size, path, status, now, expires),
            )
        self._db.commit()
        return Entry(key, url, "alias" if existing_hash else "url", None if existing_hash
                     else content_hash, size, path, status, now, expires)

    def forget(self, url: str) -> bool:
        key = canonical_url(url)
        cursor = self._db.execute("DELETE FROM dedup WHERE key = ?", (key,))
        self._db.commit()
        return cursor.rowcount > 0

    # -- reading ----------------------------------------------------------

    def known(self, url: str, *, require_artifact: bool = True) -> Entry | None:
        """The remembered asset for this URL, or None.

        ``require_artifact`` is the whole point of the status field: with it on
        (the default) an entry that only records "we once queued this" — or that
        records a failure — is not a reason to skip the asset again. An index
        that says yes to that has never had a download fail.
        """
        row = self._row("key = ?", canonical_url(url))
        if row is None:
            return None
        entry = Entry(*row)
        if entry.expires_at <= self.clock():
            return None
        if require_artifact and not self._artifact_present(entry):
            return None
        return entry

    def known_hash(
        self, content_hash: str | None, *, require_artifact: bool = True
    ) -> Entry | None:
        """The asset with these exact bytes, wherever its URL now points."""
        if not content_hash:
            return None
        row = self._row("hash = ?", content_hash)
        if row is None:
            return None
        entry = Entry(*row)
        if entry.expires_at <= self.clock():
            return None
        if require_artifact and not self._artifact_present(entry):
            return None
        return entry

    def entry(self, url: str) -> Entry | None:
        """Whatever is stored for this URL, expired or merely-queued included.

        The unfiltered read, for reporting and for the tests that want to see the
        row the polite read refused to believe.
        """
        row = self._row("key = ?", canonical_url(url))
        return Entry(*row) if row is not None else None

    def rows(self, *, limit: int = 50, include_expired: bool = False) -> list[Entry]:
        """The index as rows, most recently seen first — what a listing prints.

        Expired entries stay hidden by default: the question a listing answers is
        what the next run will skip, and an expired entry skips nothing.
        """
        sql = "SELECT key, url, kind, hash, size, path, status, seen_at, expires_at FROM dedup"
        params: list[object] = []
        if not include_expired:
            sql += " WHERE expires_at > ?"
            params.append(self.clock())
        sql += " ORDER BY seen_at DESC, key ASC LIMIT ?"
        params.append(max(0, int(limit)))
        return [Entry(*row) for row in self._db.execute(sql, params).fetchall()]

    def counts(self) -> dict[str, int]:
        rows = self._db.execute(
            "SELECT status, COUNT(*) FROM dedup GROUP BY status ORDER BY status"
        ).fetchall()
        out = {str(status): int(count) for status, count in rows}
        out["total"] = sum(out.values())
        out["expired"] = int(
            self._db.execute(
                "SELECT COUNT(*) FROM dedup WHERE expires_at <= ?", (self.clock(),)
            ).fetchone()[0]
        )
        return out

    # -- upkeep -----------------------------------------------------------

    def prune(self) -> dict[str, int]:
        """Drop expired rows, then trim the oldest past the cap. Returns counts."""
        now = self.clock()
        expired = self._db.execute("DELETE FROM dedup WHERE expires_at <= ?", (now,)).rowcount
        total = self._db.execute("SELECT COUNT(*) FROM dedup").fetchone()[0]
        trimmed = 0
        if total > self.limit:
            excess = total - self.limit
            trimmed = self._db.execute(
                "DELETE FROM dedup WHERE key IN ("
                " SELECT key FROM dedup ORDER BY seen_at ASC, key ASC LIMIT ?)",
                (excess,),
            ).rowcount
        self._db.commit()
        return {"expired": int(expired), "trimmed": int(trimmed)}

    # -- internals --------------------------------------------------------

    def _artifact_path(self, value: str) -> Path:
        path = Path(value)
        return path if path.is_absolute() else Path(self.path).parent / path

    def _artifact_present(self, entry: Entry) -> bool:
        """Revalidate the artifact behind a remembered row at read time."""
        if not entry.has_artifact:
            return False
        path = self._artifact_path(entry.path or "")
        try:
            stat = path.stat()
            if not path.is_file() or stat.st_size != entry.size:
                return False
            if entry.hash:
                digest = hashlib.sha256()
                with path.open("rb") as handle:
                    for piece in iter(lambda: handle.read(1024 * 1024), b""):
                        digest.update(piece)
                if f"sha256:{digest.hexdigest()}" != entry.hash:
                    return False
            return True
        except OSError:
            return False

    # M-54: the clause is interpolated into SQL. It is an internal vocabulary,
    # not caller input — but an allowlist makes that fact enforced rather than
    # assumed.
    _ROW_CLAUSES = frozenset({"key = ?", "hash = ?"})

    def _row(self, clause: str, value: object) -> tuple | None:
        if clause not in self._ROW_CLAUSES:
            raise ValueError(f"unknown dedup clause: {clause!r}")
        return self._db.execute(
            "SELECT key, url, kind, hash, size, path, status, seen_at, expires_at"
            f" FROM dedup WHERE {clause}",
            (value,),
        ).fetchone()


def default_dedup_path() -> Path:
    """Where the dedup index lives unless ``SCRAPER_DEDUP`` names another file."""
    override = os.environ.get(DEDUP_ENV_VAR, "").strip()
    if override:
        return Path(override).expanduser()
    return default_state_path().parent / "dedup.sqlite3"


def item_entry(item: AcquisitionItem) -> dict[str, object]:
    """The fields of a handoff item worth remembering — no headers, no secrets.

    A dedup row is a durable record, so it keeps what identifies the asset and
    nothing that could be a credential: the session hint already lives in the
    sidecar, and copying a Cookie here would double the places to scrub.
    """
    return {
        "url": item.url,
        "status": QUEUED,
        "path": None,
        "size": None,
    }
