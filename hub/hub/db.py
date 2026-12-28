"""SQLite persistence — schema, migrations, WAL mode.



Design doc: hub-design.md §7b. One job = one row, one item = one row.

WAL mode + busy_timeout=20000. The timeout is generous because a second hub
process (the Tor lane) shares this file, so a write can wait behind another
process rather than only another thread. Migrations via schema_version table so schema

bumps don't require nuking state.

"""



from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Optional

from .hostnames import host_of, is_loopback_host, normalize_host
from .secret_box import seal_cookies, unseal_cookies


_COOKIE_JAR_MARKER = "__ablierated_cookie_jar__"


def _pack_cookie_jar(legacy, records):
    """Keep scoped records inside the existing sealed cookie column."""
    if records:
        return {_COOKIE_JAR_MARKER: 1, "legacy": legacy or {}, "records": records}
    return legacy


def _unpack_cookie_jar(value):
    if isinstance(value, dict) and value.get(_COOKIE_JAR_MARKER) == 1:
        return value.get("legacy") or {}, value.get("records") or []
    return value, None


def _sealed_item_cookies(item):
    jar = _pack_cookie_jar(item.get("cookies"), item.get("cookieRecords"))
    return seal_cookies(json.dumps(jar)) if jar else None


def _tighten_windows_acl(path) -> None:
    """Cut inherited ACEs so only the current user reads this file. os.chmod is
    a no-op on Windows, and an SMB share's inherited ACEs grant Authenticated
    Users read — which is exactly the cookie-jar leak M-152 closes."""
    try:
        import subprocess
        user = os.environ.get("USERNAME") or ""
        if not user:
            return
        subprocess.run(
            ["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:F"],
            capture_output=True, check=False, timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:
        pass

SCHEMA_V1 = """

CREATE TABLE schema_version (

  version INTEGER PRIMARY KEY,

  applied_at TEXT NOT NULL

);

CREATE TABLE jobs (

  jobId TEXT PRIMARY KEY,

  created_at TEXT NOT NULL,

  updated_at TEXT NOT NULL,

  lane TEXT NOT NULL,

  priority INTEGER NOT NULL DEFAULT 50,

  namingHint TEXT,

  source TEXT,

  downloadRoot TEXT,

  idempotency_key TEXT UNIQUE

);

CREATE TABLE items (

  itemId TEXT PRIMARY KEY,

  jobId TEXT NOT NULL REFERENCES jobs(jobId),

  url TEXT NOT NULL,

  urls TEXT,

  lane TEXT NOT NULL,

  status TEXT NOT NULL,

  bytesDone INTEGER DEFAULT 0,

  bytesTotal INTEGER,

  errorClass TEXT,

  errorCode TEXT,

  retryAttempt INTEGER DEFAULT 0,

  partPath TEXT,

  checksum TEXT,

  finalName TEXT,

  ackedChunks TEXT,

  created_at TEXT NOT NULL,

  updated_at TEXT NOT NULL

);

CREATE INDEX idx_items_state ON items(status);

CREATE INDEX idx_items_job ON items(jobId);

CREATE TABLE ledger (

  ledgerId TEXT PRIMARY KEY,

  jobId TEXT,

  itemId TEXT,

  stage TEXT NOT NULL,

  ts TEXT NOT NULL,

  queueDepth INTEGER,

  backpressure INTEGER,

  diskLagMs INTEGER,

  detail TEXT

);

CREATE TABLE config (

  key TEXT PRIMARY KEY,

  value TEXT

);

"""


# v2: the per-item Tor exit. Workers are fed list_items() rows, not the enqueue
# payload, so ItemInput.proxy needs a column of its own or it dies on arrival.

SCHEMA_V2 = """

ALTER TABLE items ADD COLUMN proxy TEXT;

"""

# v3: whether an item had to leave its Tor exit to succeed. A Cloudflare 403 is
# the exit's problem, not the URL's, so the lane retries direct once; without
# this column the batch cannot say which files came from the exit and which did
# not.
SCHEMA_V3 = """

ALTER TABLE items ADD COLUMN proxyBypassed INTEGER DEFAULT 0;

"""

# v4: the cookies that unlock the URL. CloudFront-signed CDNs refuse every
# segment without a signed cookie (sex.com answers the master, then 403s each
# variant with "Missing Key-Pair-Id"), and the server-side lanes hold no jar.
SCHEMA_V4 = """

ALTER TABLE items ADD COLUMN cookies TEXT;

"""

# v5: the scraped record (title sources, page, site) so the hub can write the
# sidecar the native host writes for browser downloads. Without it a hub file
# lands as an opaque blob named after its URL.
SCHEMA_V5 = """

ALTER TABLE items ADD COLUMN metadata TEXT;

"""

# v6: item priority. The reprioritize command wrote retryAttempt because there was
# nowhere else to put it, and the pump served rows in insertion order regardless.
SCHEMA_V6 = """

ALTER TABLE items ADD COLUMN priority INTEGER DEFAULT 50;

"""

# v7: item referer. The wire carried it (ItemInput.referer) and the extension
# sent it (the task's page URL), but no column meant the worker's header
# builder always sent none — and CDNs that gate media delivery on Referer
# (ev.phncdn.com answers 404 without one; verified 2026-12-06) rejected every
# hub fetch of their IP-bound stream URLs.
# v8: lane3-widepipe receipt: engine name, executed/keyCount from its JSON
# stdout, and the final output path (mirrors finalPath in the SSE event).
# v9: whether the hub fetched the segments itself and how many pieces.
SCHEMA_V9 = """ALTER TABLE items ADD COLUMN segmentsFetched INTEGER DEFAULT 0;
ALTER TABLE items ADD COLUMN segmentsSource TEXT;
"""

# v10: per-item headers. ItemInput.headers rode the wire and the schema
# accepted them (M-116: "persisted, and become headers"), but no column
# existed — the worker's header builder never saw them, and a client that
# sent a captured header set believed it rode. Sealed at rest like the jar.
SCHEMA_V10 = """ALTER TABLE items ADD COLUMN headers TEXT;
"""

# v11: the per-host lane ledger — the hub's half of the learned bypass.
# bypass.py keeps lane outcomes per host on disk and the extension mirrors
# them on chrome.storage; the hub had neither, so a lane that answered through
# one host kept paying the same dead strategy on the next item from it. One row
# per (host, lane): outcome counts, the classified reason of the last failure,
# and the last-outcome time. Same semantics everywhere: proven lanes rotate to
# the front, three failures demote, seven days of memory.
SCHEMA_V11 = """CREATE TABLE IF NOT EXISTS lane_outcomes (
  host TEXT NOT NULL,
  lane TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  fail INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  ts REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (host, lane)
);
"""

# v13: crawl/download plans — a named batch of targets the operator stages and
# releases as one unit. Staging expands a plan into items created paused, so a
# plan is reviewable and spends no bandwidth until it is released.
SCHEMA_V13 = """CREATE TABLE IF NOT EXISTS plans (
  planId TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  targets_json TEXT NOT NULL,
  job_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
"""

# v14: presentation bookkeeping (RT-PRESENT). A stored page URL is not a
# download yet — something with a real browser has to open it and mint the
# signed link. presentedAt is null until the hub hands the URL to a browser by
# /next, which is what makes "waiting to be presented" a countable number
# instead of a guess. It is not a claim about the download queue.
SCHEMA_V14 = """ALTER TABLE items ADD COLUMN presentedAt TEXT;
"""

# v15: per-attempt history (RT-ATTEMPT). items.retryAttempt is a counter, and
# since RT-RETRY made Retry re-arm the row in place, the counter is the ONLY
# trace a row has of its own past: attempt 3 says two earlier tries happened and
# not what they were, where they ran, how long they took or what they said. One
# row per finished try, keyed by (itemId, attempt, lane) so a lane that retried
# the same attempt leaves its own fact and a re-run overwrites its own stale
# answer rather than accreting.
SCHEMA_V15 = """CREATE TABLE IF NOT EXISTS attempts (
  itemId TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  lane TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL,
  errorClass TEXT,
  errorCode TEXT,
  ms INTEGER,
  bytesDone INTEGER,
  proxy TEXT,
  finishedAt REAL NOT NULL,
  PRIMARY KEY (itemId, attempt, lane)
);
"""

# v16: the hop that actually served the item (RT-ROUTE). items.proxy is the
# request — what the sender asked for — and items.proxyBypassed only says the
# exit was skipped, never by which route the bytes arrived instead. Measured
# 2026-12-14: 4 rows in 1035 carried a proxy at all, and the hub could not
# answer "did this file leave the house through the home line?" for any of the
# 939 server-safe pulls — the one question the hidden-pull rule exists to make
# auditable. Three values, one meaning each: the proxy URL when the exit served
# it, 'direct' when the exit was offered and skipped, 'home' when nothing was
# ever offered, plus 'engine' for widepipe (its own HTTP, no proxy plumbing at
# all — widepipe_segments.py had zero proxy references). NULL means the row
# predates the stamp or its lane never reached the wire; it never means home.
SCHEMA_V16 = """ALTER TABLE items ADD COLUMN route TEXT;
"""

# v17: the request the hub actually sent (RT-STAMP). items.headers exists since
# v10 and is NULL in 0 of 1176 live rows — M-116's column waited for a sender
# that never started sending, so no row could say which User-Agent or Referer
# its bytes were fetched under, and a retry could not be replayed. It is not
# reused for the effective request because _browser_headers() treats that column
# as item-supplied input that WINS over the assembled headers: writing the
# derived request back into it would make the derived value an input on the next
# attempt, and a Referer the host refused (REFERER_HOSTILE) would come back from
# the dead column and undo the learned drop. Plaintext on purpose: with the
# credential headers excluded there is nothing secret in it, and a shell can
# read it without the key.
SCHEMA_V17 = """ALTER TABLE items ADD COLUMN request TEXT;
"""

# v18: the page the URL came from (RT-PAGE). ItemInput carries pageUrl, the
# plans path carries it, and widepipe's dead-link refresh reads it -- but the
# column never existed, so it was dropped at the INSERT and every worker that
# re-read its row from the database saw None. That is what made
# _refresh_url's `item.get("pageUrl") or item.get("referer")` a one-armed
# branch: measured 2026-12-14 on the live hub, 75 of the 536 expired (http-410)
# rows carry no referer at all, so those links had no recorded route back to a
# page that could re-mint them, and 145 of the 150 referer-less rows carry no
# metadata either -- the page identity was thrown away at enqueue.
# The migration also backfills, because the page was thrown away but not lost: the
# extension always sent it, it landed in metadata.pageUrl, and there was no column
# to receive it. Measured 2026-12-15 on a copy of the live hub.db (schema 14, 1252
# item rows): 1084 rows carry metadata.pageUrl, 1102 carry a referer, and the two
# NEVER disagree (0 rows), so this UPDATE gives 1105 of 1252 rows -- including 638
# of the 712 expired ones, the dead signed URLs the operator wants re-minted -- a
# page to re-open from, instead of lighting up only for rows created after the
# restart. The CASE guard is load-bearing: _migrate swallows
# sqlite3.OperationalError per statement, so an unguarded json_extract over a
# legacy non-JSON metadata blob would raise, be swallowed, and the backfill would
# silently not have happened.
SCHEMA_V18 = """ALTER TABLE items ADD COLUMN pageUrl TEXT;

UPDATE items
   SET pageUrl = COALESCE(
         CASE WHEN JSON_VALID(metadata) THEN NULLIF(json_extract(metadata, '$.pageUrl'), '') END,
         NULLIF(referer, ''))
 WHERE pageUrl IS NULL;
"""

# v19: how long the run took (RT-DURATION). Measured 2026-12-14 on the live db:
# items has created_at and updated_at at ONE-second resolution and 12 rows of a
# burst share one second, so a row cannot even tell you whether it ran for a
# third of a second; meanwhile attempts.ms has been recording per-try durations
# since RT-ATTEMPT and nothing on a row could read them back. Both columns are
# written by the worker, so this is run duration, not queue-plus-run: the two
# questions an operator asks are "how long did the download take" and "how long
# did it wait", and only the first one is worth a column.
SCHEMA_V19 = """ALTER TABLE items ADD COLUMN startedAt TEXT;
ALTER TABLE items ADD COLUMN durationMs INTEGER;
"""
# v20: the exit the hub OFFERED (RT-OFFERED). items.proxy is the SENDER's ask, and
# it is empty in 650 of 650 live rows — measured 2026-12-16 on a WAL snapshot —
# because the senders on this machine never name an exit: the exit comes from
# config.json's socks_proxy through _proxies_for. items.route names the hop that
# SERVED, and the corpus says so where it was stamped (114 rows: 50 with
# socks5h://127.0.0.1:9055, 64 'engine', zero 'direct', zero 'home'), but the
# offer is nowhere. The moment a hop is skipped, route reads 'direct' and the URL
# of the exit that was skipped is gone; a 'home' row cannot be told apart from "no
# exit was configured". One column, and route's own vocabulary for its first and
# third words — the proxy URL verbatim, or 'home' — so there is no fourth word to
# learn. NULL keeps the meaning route gave it: the row predates the stamp or its
# lane never reached the wire. It never means home.
#
# RT-PROXYWORD correction to the first line, measured 2026-12-16: dc584d2 moved
# the exit decision to enqueue (`JobManager._effective_proxy`, jobs.py) and stores
# its result INTO items.proxy, so that column is no longer strictly the sender's
# ask — it is the exit the row was TOLD to ride, in bare `host:port` form. It has
# to be that: `item_subdir()` re-reads items.proxy on every later read to place
# the .part and the final file, so a column that held only the raw ask would put a
# resumed download's .part and its finished file in different folders. The
# "empty in 650 of 650" figure above describes the rows that predate dc584d2 and
# stays true of them — nothing was backfilled. The two columns are then the same
# exit in two vocabularies, written at two different times: items.proxy at
# enqueue (before any byte moves, because placement asks first), items.offeredProxy
# when a lane actually reaches the wire. A row can therefore name its exit with
# offeredProxy still NULL; that NULL means "no lane ran", never "no exit was
# offered". Pinned by tests/test_offered.py.
SCHEMA_V20 = """ALTER TABLE items ADD COLUMN offeredProxy TEXT;
"""

# v21: which row this row is a retry OF (RT-LINEAGE). A console retry does not
# re-arm in place — it enqueues a NEW row whose itemId is built from the old one
# (`retry-${parent}-${Date.now()}`, ui/console.js), so the lineage exists only as
# a string: measured 2026-12-16 on the live table, 42 rows start with `retry-`,
# nested to three deep (`retry-retry-retry-e1f0ae92…-1797231910898-1797236663114`),
# and disk.py:68 + media-naming.js carry a `(?:retry-)+item-…` junk regex purely
# so the chain never reaches a filename. Two consequences, both measured: a
# console retry leaves the previous row's trail stranded (attempts' PK is
# (itemId, attempt, lane) and the new try is a different itemId — 121 rows for 121
# distinct items, one each), and `hub replay` on the fourth generation cannot name
# the first. Nothing was backfilled, deliberately: stripping `retry-` and the
# trailing numeric component yields a string that names a row in items for only 4
# of the 42, and for the other 38 that string appears in items AND across the
# 973-row ledger exactly zero times — so it is a bad rule, not a pruned ancestor
# (the senders build these ids from their own base strings, not from a hub
# itemId). An invented ancestor is worse than a NULL that says "not recorded", and
# NULL means exactly that: a first-generation row, or a row from before this
# column.
SCHEMA_V21 = """ALTER TABLE items ADD COLUMN parentItem TEXT;
"""

SCHEMA_V8 = """ALTER TABLE items ADD COLUMN engine TEXT;
ALTER TABLE items ADD COLUMN executed INTEGER DEFAULT 0;
ALTER TABLE items ADD COLUMN keyCount INTEGER DEFAULT 0;
ALTER TABLE items ADD COLUMN output TEXT;
"""

SCHEMA_V7 = """

ALTER TABLE items ADD COLUMN referer TEXT;


"""



TERMINAL_STATUSES = ("complete", "failed", "expired", "cancelled")





def _utcnow_iso() -> str:

    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z"





class LockedConnection:

    """One sqlite handle for the hub's whole worker pool.

    sqlite refuses to be entered from two threads at once: it answers
    SQLITE_MISUSE, which CPython raises as
    InterfaceError("bad parameter or other API misuse") — the failure the
    worker pool used to record as hub-offline. Every call takes a recursive
    lock, recursive because list_items and list_jobs reach get_item/get_job
    through this same handle.
    """

    def __init__(self, path):
        self._lock = threading.RLock()
        self._sqlite = sqlite3.connect(str(path), check_same_thread=False)
        # Keep ordinary statements in autocommit mode so create_job_with_items()
        # can own an explicit BEGIN IMMEDIATE without inheriting an implicit one.
        self._sqlite.isolation_level = None

    def execute(self, *args, **kwargs):
        with self._lock:
            return CursorProxy(self._sqlite.execute(*args, **kwargs), self._lock)

    def cursor(self):
        with self._lock:
            return CursorProxy(self._sqlite.cursor(), self._lock)

    def commit(self):
        with self._lock:
            self._sqlite.commit()

    def rollback(self):
        with self._lock:
            self._sqlite.rollback()

    def close(self):
        with self._lock:
            self._sqlite.close()


class CursorProxy:

    """A cursor whose every read and write takes the connection's lock."""

    def __init__(self, cursor, lock):
        self._cursor = cursor
        self._lock = lock

    @property
    def description(self):
        with self._lock:
            return self._cursor.description

    def execute(self, *args, **kwargs):
        with self._lock:
            return CursorProxy(self._cursor.execute(*args, **kwargs), self._lock)

    def fetchone(self):
        with self._lock:
            return self._cursor.fetchone()

    def fetchall(self):
        with self._lock:
            return self._cursor.fetchall()

    @property
    def rowcount(self):
        # M-37's jobsPruned reads rowcount off the proxy; without this the
        # attribute does not exist and every hub start dies in prune_terminal.
        with self._lock:
            return self._cursor.rowcount

    @property
    def lastrowid(self):
        with self._lock:
            return self._cursor.lastrowid


# The statuses that still occupy a slot, mirrored from the extension's
# HUB_ACTIVE_STATUSES (lib/hub-client.js) and ItemState in protocol.py. `paused`
# is deliberately absent: a paused row is holding its name, not a download slot,
# and the extension's backpressure gate has counted it that way since it shipped.
ACTIVE_BACKLOG_STATUSES = ("queued", "connecting", "downloading", "resuming")

# RT-DEADTOLL: the dead signed link, by CAUSE rather than by status. Two writers
# both fixed on 2026-12-14 filed the same death under different rows — RT-4XX
# caught an answered 410 being classed `hub-offline`, and before `expire_item`
# grew a producer nothing wrote `expired` at all, so a correctly-classed 410 still
# landed `failed`. Measured 2026-12-16: 45 rows say `expired`, and 11 more carry
# `http-410` under `failed`, which is why the dead-link tally cannot key on the
# status. `%http-410%` and not `%410%`: the live corpus holds `no widepipe engine
# configured for ip410264927.ahcdn.com`, an engine complaint wearing a 410 by
# substring. See expiry_where() for the split and its unwitnessed zero.
DEAD_LINK_CAUSE_WHERE = ("status = 'expired' OR errorClass IN ('expired-url', "
                         "'signing-expired') OR errorCode LIKE '%http-410%'")


class HubDB:

    def __init__(self, path: Path):

        self.path = Path(path)

        self.path.parent.mkdir(parents=True, exist_ok=True)

        self.conn = LockedConnection(self.path)
        self._transaction_depth = 0

        self.conn.execute("PRAGMA journal_mode=WAL")

        self.conn.execute("PRAGMA busy_timeout=20000")

        self.conn.execute("PRAGMA foreign_keys=ON")

        self._migrate()

        # M-152: the DB carries the sealed cookie jar and every item URL; the
        # WAL/SHM siblings hold those pages too. A clean shutdown deletes
        # -wal/-shm. The next start recreates them — the journal_mode pragma
        # on a database already in WAL mode, the first write inside _migrate
        # on a new file — with the parent directory's inherited DACL. os.chmod
        # does not change that DACL, so seal the files only after they exist
        # and before any later cookie or URL page (including the re-seal).
        for sibling in (self.path, Path(str(self.path) + "-wal"), Path(str(self.path) + "-shm")):
            try:
                if sibling.exists():
                    os.chmod(sibling, 0o600)
                    if os.name == "nt":
                        _tighten_windows_acl(sibling)
            except OSError:
                pass



    # ------------------------------------------------------------- migrations



    def _migrate(self) -> None:

        cur = self.conn.cursor()

        cur.execute(

            "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'"

        )

        if cur.fetchone() is None:

            for stmt in SCHEMA_V1.split(";"):

                stmt = stmt.strip()

                if stmt:

                    cur.execute(stmt)

            cur.execute(

                "INSERT INTO schema_version(version, applied_at) VALUES (1, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

            current = 1

        else:

            cur.execute("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1")

            row = cur.fetchone()

            current = row[0] if row else 0

        # v1 is the only whole-schema import; later versions are patches that
        # append here.

        if current < 1:

            for stmt in SCHEMA_V1.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # table already exists - fine

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (1, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 2:

            for stmt in SCHEMA_V2.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (2, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 3:

            for stmt in SCHEMA_V3.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (3, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 4:

            for stmt in SCHEMA_V4.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (4, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 5:

            for stmt in SCHEMA_V5.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (5, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 6:

            for stmt in SCHEMA_V6.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (6, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 7:

            for stmt in SCHEMA_V7.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (7, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()



        if current < 9:

            for stmt in SCHEMA_V9.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (9, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 8:

            for stmt in SCHEMA_V8.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (8, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()

        if current < 10:

            for stmt in SCHEMA_V10.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # ALTER on a DB that already carries the column

            cur.execute(

                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (10, ?)",

                (_utcnow_iso(),),

            )

            self.conn.commit()
        if current < 11:

            for stmt in SCHEMA_V11.split(";"):

                stmt = stmt.strip()

                if stmt:

                    try:

                        cur.execute(stmt)

                    except sqlite3.OperationalError:

                        pass  # table already present on a hand-migrated DB

            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (11, ?)",
                (_utcnow_iso(),),

            )

            self.conn.commit()
        if current < 12:
            # v12: canonicalize lane-memory host keys. Older writers could store
            # www./case/trailing-dot variants under separate primary keys.
            rows = cur.execute(
                "SELECT host, lane, ok, fail, status, ts FROM lane_outcomes").fetchall()
            merged = {}
            for host, lane, ok, fail, status, ts in rows:
                key = (normalize_host(host), lane)
                entry = merged.setdefault(key, {
                    "ok": 0, "fail": 0, "status": None, "ts": 0.0
                })
                entry["ok"] += int(ok or 0)
                entry["fail"] += int(fail or 0)
                timestamp = float(ts or 0)
                if timestamp >= entry["ts"]:
                    entry["ts"] = timestamp
                    entry["status"] = status
            cur.execute("DELETE FROM lane_outcomes")
            for (host, lane), entry in merged.items():
                cur.execute(
                    "INSERT INTO lane_outcomes(host, lane, ok, fail, status, ts) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (host, lane, entry["ok"], entry["fail"], entry["status"], entry["ts"]))
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (12, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 13:
            for stmt in SCHEMA_V13.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # table already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (13, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 14:
            for stmt in SCHEMA_V14.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (14, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 15:
            for stmt in SCHEMA_V15.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # table already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (15, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 16:
            for stmt in SCHEMA_V16.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (16, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 17:
            for stmt in SCHEMA_V17.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (17, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 18:
            for stmt in SCHEMA_V18.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (18, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 19:
            for stmt in SCHEMA_V19.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (19, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 20:
            for stmt in SCHEMA_V20.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (20, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()
        if current < 21:
            for stmt in SCHEMA_V21.split(";"):
                stmt = stmt.strip()
                if stmt:
                    try:
                        cur.execute(stmt)
                    except sqlite3.OperationalError:
                        pass  # column already present on a hand-migrated DB
            cur.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (21, ?)",
                (_utcnow_iso(),),
            )
            self.conn.commit()

    # ---------------------------------------------------------------- attempts

    def item_route(self, itemId: str) -> Optional[str]:
        """The hop that served this item's last try (RT-ROUTE).

        Read with one statement instead of get_item(): this runs on the worker's
        finally path for every item, and the full row costs a cookie/header
        unseal that this answer does not need. None means nothing was stamped —
        it does not mean the home line."""
        try:
            row = self.conn.execute(
                "SELECT route FROM items WHERE itemId=?", (itemId,)).fetchone()
        except sqlite3.OperationalError:
            return None      # predates V16 on a hub whose migrations have not run
        return row[0] if row else None

    def stamp_request(self, itemId: str, headers: dict) -> None:
        """Persist the request the lane actually sent (RT-STAMP).

        Credential headers are dropped here, once, so the rule cannot drift
        between callers: the jar has its own sealed column and a plaintext copy
        of a session cookie in this one would put the session somewhere the
        seal does not reach. Nothing reads this column back into a request —
        see SCHEMA_V17 for why writing it into `headers` would.
        """
        skip = ("cookie", "authorization", "x-api-key")
        clean = {}
        for name, value in (headers or {}).items():
            if not name or value in (None, ""):
                continue
            if str(name).strip().lower() in skip:
                continue
            clean[str(name)] = str(value)
        if not clean:
            return
        self.update_item(itemId, request=json.dumps(clean, sort_keys=True))

    def record_attempt(self, itemId: str, *, attempt: int = 0, lane: str = "",
                       outcome: str, errorClass=None, errorCode=None,
                       ms=None, bytesDone=None, proxy=None,
                       finishedAt: float | None = None) -> dict:
        """One finished try, written once by the worker.

        This is the row that answers "why did that take four tries", which
        items.retryAttempt cannot: it is a counter, and since RT-RETRY made
        Retry re-arm the row in place, nothing else survives about the earlier
        tries. `lane` is part of the key because one try can legitimately be
        recorded by two lanes (the degraded fallback and the manifest escalation
        both re-dispatch); INSERT OR REPLACE means a re-run of the same
        attempt+lane replaces its own stale answer instead of accreting.
        """
        import time as _time
        if bytesDone is None:
            row = self.conn.execute(
                "SELECT bytesDone FROM items WHERE itemId = ?", (itemId,)).fetchone()
            bytesDone = int(row[0]) if row and row[0] is not None else None
        finished_at = float(finishedAt if finishedAt is not None else _time.time())
        record = {
            "itemId": itemId,
            "attempt": int(attempt or 0),
            "lane": lane or "",
            "outcome": outcome,
            "errorClass": errorClass,
            "errorCode": errorCode,
            "ms": int(ms) if ms is not None else None,
            "bytesDone": int(bytesDone) if bytesDone is not None else None,
            "proxy": proxy,
            "finishedAt": finished_at,
        }
        self.conn.execute(
            "INSERT OR REPLACE INTO attempts(itemId, attempt, lane, outcome, errorClass, "
            "errorCode, ms, bytesDone, proxy, finishedAt) "
            "VALUES (:itemId, :attempt, :lane, :outcome, :errorClass, :errorCode, :ms, "
            ":bytesDone, :proxy, :finishedAt)", record)
        self.conn.commit()
        return record

    def list_attempts(self, itemId: str) -> list[dict]:
        """Every recorded try for one item, oldest first."""
        names = ("itemId", "attempt", "lane", "outcome", "errorClass", "errorCode",
                 "ms", "bytesDone", "proxy", "finishedAt")
        rows = self.conn.execute(
            f"SELECT {', '.join(names)} FROM attempts WHERE itemId = ? "
            "ORDER BY finishedAt ASC", (itemId,)).fetchall()
        return [dict(zip(names, row, strict=True)) for row in rows]

    def attempt_count(self) -> int:
        """Rows in attempts — 0 on a hub that has not finished a try since upgrading."""
        return int(self.conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0] or 0)

    def lineage(self, itemId: str, limit: int = 8) -> list[dict]:
        """This row and the rows it is a retry OF, oldest generation first
        (RT-LINEAGE).

        Read with two columns instead of get_item() for the same reason as
        item_route(): the full row costs a cookie/header unseal this answer does
        not need. One hop per read, capped at `limit` generations, and cycle-safe
        — a parent that names itself, or an ancestor that names a descendant, ends
        the walk instead of looping it forever. `missing` True means the id is
        known but the row is not (pruned, or never enqueued here); the first entry
        is the OLDEST ROW FOUND, which is not a claim that it is the root.
        """
        chain: list[dict] = []
        seen: set[str] = set()
        current = itemId
        while current and current not in seen and len(chain) < limit:
            seen.add(current)
            row = self.conn.execute(
                "SELECT itemId, parentItem, status FROM items WHERE itemId = ?",
                (current,)).fetchone()
            if row is None:
                chain.append({"itemId": current, "status": None, "missing": True})
                break
            chain.append({"itemId": row[0], "status": row[2], "missing": False})
            current = row[1]
        chain.reverse()
        for generation, entry in enumerate(chain):
            entry["generation"] = generation
        return chain

    def last_attempt_bytes(self, item_ids=None) -> dict:
        """itemId -> bytesDone on that item's newest recorded try (RT-MOVED).

        items.bytesDone is disk truth: jobs._terminate_item zeroes it as part of
        releasing the .part, so a row that pulled 336 MB and then lost its socket reads
        0 in `hub tail` and on the console (RT-ATTEMPTBYTES put the number in the
        attempts trail; this is the display reading it back). Newest try by finishedAt,
        so for a retried item it is the last try's burn - not the biggest try, not the
        sum. Absent key means no trail, which is not the same claim as 0.
        """
        if item_ids is None:
            rows = self.conn.execute(
                "SELECT a.itemId, a.bytesDone FROM attempts a "
                "JOIN (SELECT itemId, MAX(finishedAt) AS newest FROM attempts "
                "GROUP BY itemId) t ON t.itemId = a.itemId AND t.newest = a.finishedAt"
            ).fetchall()
        else:
            ids = [str(i) for i in item_ids if i]
            if not ids:
                return {}
            marks = ",".join("?" * len(ids))
            rows = self.conn.execute(
                "SELECT a.itemId, a.bytesDone FROM attempts a "
                f"JOIN (SELECT itemId, MAX(finishedAt) AS newest FROM attempts "
                f"WHERE itemId IN ({marks}) "
                "GROUP BY itemId) t ON t.itemId = a.itemId AND t.newest = a.finishedAt",
                ids).fetchall()
        out = {}
        for item_id, bytes_done in rows:
            # Two lanes stamping the same instant tie on finishedAt; the row read last
            # wins rather than a rule being invented for a case the writer already
            # tolerates (INSERT OR REPLACE is keyed on lane for that reason).
            out[item_id] = int(bytes_done) if bytes_done is not None else None
        return out

    # ------------------------------------------------------------- lane memory

    def lane_outcomes(self, host: str) -> dict:
        """Per-lane outcome records for one host: lane -> {ok, fail, status, ts}.

        The hub mirror of bypass.py's lane-memory.json: which lane produced this
        host's media, and which keep failing. Shaping is raw — the TTL and the
        demotion rule live in lane_memory so every caller agrees on them.
        """
        host = normalize_host(host)
        # Loopback is the harness or the hub itself, never evidence that a remote
        # site rewards one lane. Returning no memory also makes pre-existing
        # loopback demotions inert instead of waiting seven days for them to age.
        if is_loopback_host(host):
            return {}
        rows = self.conn.execute(
            "SELECT lane, ok, fail, status, ts FROM lane_outcomes WHERE host = ?",
            (host,)).fetchall()
        return {
            row[0]: {"ok": row[1], "fail": row[2], "status": row[3], "ts": row[4]}
            for row in rows
        }

    def lane_trail(self, host: str) -> dict:
        """What each lane actually RAN for one host, from the attempt trail.

        RT-LANECOUNT. `lane_outcomes` counts CHARGED outcomes, and since
        RT-LANEBLAME an outcome the hop or the hub caused is stamped but not
        charged (`counts_fail=False`), so a lane can work, die, and work again
        ten times here and still read `0ok/0fail` in the ledger. Measured
        2026-12-16 on the live table: 10 of the 49 pairs sit at `0ok/0fail` with
        `status='unavailable'` — which reads as "never tried" — and joining them
        to `attempts` on host AND lane finds 39 tries for those exact pairs (38
        `hub-offline`, 1 `proxy-down`), every one of them `failed`. `justthegays.
        tv/Lane3Advanced` holds 15 such tries.

        Keyed by the ledger's dialect (the worker class), not the row's, so a
        caller can index the answer with the same name it already holds. The
        trail is the worker's own record, so it carries no TTL: the ledger ages
        out at seven days and this does not, which is the difference between a
        punishment expiring and the evidence of what ran expiring.
        """
        host = normalize_host(host)
        if not host or is_loopback_host(host):
            return {}
        want = host.lower()
        try:
            from .protocol import LANE_LABELS
            label_to_class = {label: name for name, label in LANE_LABELS.items()}
            rows = self.conn.execute(
                "SELECT i.url AS url, a.lane AS lane, a.outcome AS outcome, "
                "a.errorClass AS errorClass FROM attempts a "
                "JOIN items i ON i.itemId = a.itemId").fetchall()
        except Exception:
            return {}
        trail: dict = {}
        for url, lane, outcome, error_class in rows:
            if (host_of(url) or "").lower() != want:
                continue
            name = label_to_class.get(lane or "", lane or "")
            if not name:
                continue
            entry = trail.setdefault(name, {"tries": 0, "ok": 0, "dead": 0,
                                            "classes": {}})
            entry["tries"] += 1
            if outcome == "complete":
                entry["ok"] += 1
            else:
                entry["dead"] += 1
                key = str(error_class or "unclassified")
                entry["classes"][key] = entry["classes"].get(key, 0) + 1
        return trail

    def lane_ledger(self, hosts: int = 50) -> tuple:
        """The whole lane ledger, most-recently-active hosts first.

        RT-LANESCENSUS. `/lane-stats` answers one host at a time, which is the
        right shape for the dispatcher and the wrong shape for a person: measured
        2026-12-16 the table held 31 rows over 28 hosts, and `hub lanes` — which
        takes its host list from the newest rows — printed 2 of them and said
        nothing about the other 26, including 8 more hosts whose plain lane is
        demoted. Returns `(rows, all_hosts)` where `rows` is at most `hosts`
        hosts' worth of records as `(host, lane, ok, fail, status, ts)`, and
        `all_hosts` is the unfiltered host count so a truncated answer is visible
        as truncated instead of reading as the whole ledger.
        """
        hosts = max(1, int(hosts or 50))
        # Historical self-rows stay in SQLite for audit, but they are not site
        # learning and must not consume the operator's host window or census.
        by_host = {}
        for row in self.conn.execute(
                "SELECT host, lane, ok, fail, status, ts FROM lane_outcomes").fetchall():
            if not is_loopback_host(row[0]):
                by_host.setdefault(row[0], []).append(row)
        selected = sorted(by_host, key=lambda host: -max(row[5] for row in by_host[host]))[:hosts]
        rows = sorted((row for host in selected for row in by_host[host]),
                      key=lambda row: (row[0], row[1]))
        return rows, len(by_host)

    def note_lane_outcome(self, host: str, lane: str, ok: bool, status=None,
                          *, counts_fail: bool = True) -> None:
        """Record one lane outcome for one host. bypass.py semantics: a success
        resets the fail count, ts is the last-outcome time. Best effort like the
        rest of the memory: a record that cannot be written must not break the
        download it describes.

        RT-EXPIRED: `counts_fail=False` files a non-ok outcome without
        incrementing the demotion counter. Three fails demote a lane for that
        host, and a lane that was merely first to notice a dead signed URL
        deserves the stamp (`status` still records what happened) but not the
        demotion — the URL was gone, the lane was fine.
        """
        host = normalize_host(host)
        if not host or not lane or is_loopback_host(host):
            return
        try:
            existing = self.lane_outcomes(host).get(lane) or {}
            ok_n = int(existing.get("ok") or 0)
            fail_n = int(existing.get("fail") or 0)
            if ok:
                ok_n += 1
                fail_n = 0
            elif counts_fail:
                fail_n += 1
            self.conn.execute(
                "INSERT INTO lane_outcomes(host, lane, ok, fail, status, ts) "
                "VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(host, lane) DO UPDATE SET ok = excluded.ok, "
                "fail = excluded.fail, status = excluded.status, ts = excluded.ts",
                (host, lane, ok_n, fail_n, status, time.time()))
            self.conn.commit()
        except Exception:
            pass

    def reset_lane_fail(self, host: str, lane: str) -> bool:
        """Clear one lane's demotion counter for one host, keeping its history.

        RT-PROBE exists because `fail` can only be cleared by a run. The
        dispatcher demotes on `fail >= DEMOTE_AFTER`, a demoted lane stops
        running, and only a run resets the count — so a demotion that works is
        also a demotion that cannot end: the plain lane sits at its punishment
        count until the whole record ages out at seven days. This is the exit,
        called by the worker when the lane the demotion handed the item to
        finishes the item.

        `ok`, `status` and `ts` stay: this expires a punishment, not evidence.
        Returns False when there is nothing to clear (no record, no host), which
        is a fact and not an error.
        """
        host = normalize_host(host)
        if not host or not lane:
            return False
        try:
            existing = self.lane_outcomes(host).get(lane)
            if not existing or not int(existing.get("fail") or 0):
                return False
            self.conn.execute(
                "UPDATE lane_outcomes SET fail = 0 WHERE host = ? AND lane = ?",
                (host, lane))
            self.conn.commit()
            return True
        except Exception:
            return False

    # ------------------------------------------------------------- jobs



    # ------------------------------------------------------------- plans

    def create_plan(self, plan: dict) -> bool:
        """First-writer wins on planId, same contract as create_job."""
        now = _utcnow_iso()
        try:
            self.conn.execute(
                "INSERT INTO plans(planId, name, status, targets_json, job_ids_json, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    plan["planId"],
                    plan["name"],
                    plan.get("status", "draft"),
                    plan["targets_json"],
                    plan.get("job_ids_json", "[]"),
                    now,
                    now,
                ),
            )
            self.conn.commit()
            return True
        except sqlite3.IntegrityError:
            return False

    def get_plan(self, planId: str) -> Optional[dict]:
        cur = self.conn.execute("SELECT * FROM plans WHERE planId=?", (planId,))
        row = cur.fetchone()
        if row is None:
            return None
        return dict(zip((c[0] for c in cur.description), row, strict=True))

    def list_plans(self) -> list:
        cur = self.conn.execute("SELECT * FROM plans ORDER BY created_at DESC, planId DESC")
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, r, strict=True)) for r in cur.fetchall()]

    def update_plan(self, planId: str, **fields) -> bool:
        if not fields:
            return False
        fields["updated_at"] = _utcnow_iso()
        assignments = ", ".join(f"{key} = ?" for key in fields)
        try:
            cur = self.conn.execute(
                f"UPDATE plans SET {assignments} WHERE planId=?",
                (*fields.values(), planId),
            )
            self.conn.commit()
            return cur.rowcount > 0
        except sqlite3.Error:
            return False

    def create_job(self, job: dict) -> bool:

        """First-writer wins — returns True if created, False if it existed."""

        try:

            self.conn.execute(

                "INSERT INTO jobs(jobId, created_at, updated_at, lane, priority, namingHint, source, downloadRoot, idempotency_key)"

                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",

                (

                    job["jobId"],

                    job["created_at"],

                    job["updated_at"],

                    job["lane"],

                    job.get("priority", 50),

                    job.get("namingHint"),

                    job.get("source"),

                    job.get("downloadRoot"),

                    job.get("jobId"),  # idempotency key = jobId

                ),

            )

            if not self._transaction_depth:
                self.conn.commit()

            return True

        except sqlite3.IntegrityError:

            return False



    def _insert_job_row(self, job: dict) -> None:
        self.conn.execute(
            "INSERT INTO jobs(jobId, created_at, updated_at, lane, priority, namingHint, source, downloadRoot, idempotency_key)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                job["jobId"], job["created_at"], job["updated_at"], job["lane"],
                job.get("priority", 50), job.get("namingHint"), job.get("source"),
                job.get("downloadRoot"), job.get("jobId"),
            ),
        )

    def _insert_item_row(self, item: dict) -> None:
        self.conn.execute(
            "INSERT INTO items(itemId, jobId, url, urls, lane, status, bytesDone, bytesTotal,"
            " errorClass, errorCode, retryAttempt, partPath, checksum, finalName, ackedChunks, proxy,"
            " cookies, metadata, priority, referer, pageUrl, parentItem, headers, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                item["itemId"], item["jobId"], item["url"],
                json.dumps(item.get("urls")) if item.get("urls") else None,
                item["lane"], item.get("status", "queued"), item.get("bytesDone", 0),
                item.get("bytesTotal"), item.get("errorClass"), item.get("errorCode"),
                item.get("retryAttempt", 0), item.get("partPath"), item.get("checksum"),
                item.get("finalName"), json.dumps(item.get("ackedChunks", [])), item.get("proxy"),
                _sealed_item_cookies(item),
                json.dumps(item.get("metadata")) if item.get("metadata") else None,
                item.get("priority", 50), item.get("referer"), item.get("pageUrl"),
                item.get("parentItem"),
                seal_cookies(json.dumps(item.get("headers"))) if item.get("headers") else None,
                item["created_at"], item["updated_at"],
            ),
        )

    def create_job_with_items(self, job: dict, build_items) -> bool:
        """Create a job and all of its items in one SQLite transaction.

        ``build_items`` runs after the job insert, so JobManager.item_subdir()
        can read the same uncommitted job row while deriving each part path.
        The unique job ID decides which concurrent caller owns the creation.
        """
        with self.conn._lock:
            self._transaction_depth += 1
            try:
                self.conn.execute("BEGIN IMMEDIATE")
                self._insert_job_row(job)
                for item in build_items():
                    self._insert_item_row(item)
                self.conn.commit()
                return True
            except sqlite3.IntegrityError:
                self.conn.rollback()
                return False
            except Exception:
                self.conn.rollback()
                raise
            finally:
                self._transaction_depth -= 1


    def get_job(self, jobId: str) -> Optional[dict]:

        cur = self.conn.execute("SELECT * FROM jobs WHERE jobId=?", (jobId,))

        row = cur.fetchone()

        if row is None:

            return None

        # The cursor that fetched the row already knows the column names; a second
        # probe query could drift from the first, so zip strict and fail loudly.
        return dict(zip((d[0] for d in cur.description), row, strict=True))



    def list_jobs(self) -> list[dict]:
        """All jobs in one cursor read, not one get_job() query per ID."""
        cur = self.conn.execute("SELECT * FROM jobs ORDER BY created_at ASC")
        names = [column[0] for column in cur.description]
        return [dict(zip(names, row, strict=True)) for row in cur.fetchall()]



    # ------------------------------------------------------------- items



    def create_item(self, item: dict) -> bool:

        try:

            self.conn.execute(

                "INSERT INTO items(itemId, jobId, url, urls, lane, status, bytesDone, bytesTotal,"

                " errorClass, errorCode, retryAttempt, partPath, checksum, finalName, ackedChunks, proxy,"

                " cookies, metadata, priority, referer, pageUrl, parentItem, headers, created_at, updated_at)"

                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",

                (

                    item["itemId"],

                    item["jobId"],

                    item["url"],

                    json.dumps(item.get("urls")) if item.get("urls") else None,

                    item["lane"],

                    item.get("status", "queued"),

                    item.get("bytesDone", 0),

                    item.get("bytesTotal"),

                    item.get("errorClass"),

                    item.get("errorCode"),

                    item.get("retryAttempt", 0),

                    item.get("partPath"),

                    item.get("checksum"),

                    item.get("finalName"),

                    json.dumps(item.get("ackedChunks", [])),

                    item.get("proxy"),

                    # M-36: the jar is sealed at rest; a None seal (no keychain)
                    # means the cookies ride the job, not the DB row.
                    _sealed_item_cookies(item),

                    json.dumps(item.get("metadata")) if item.get("metadata") else None,

                    item.get("priority", 50),

                    item.get("referer"),

                    # RT-PAGE: the page the URL came from. Persisted so a worker
                    # that re-reads its row can still find the page -- that is
                    # the only reason widepipe's refresh path has a page branch.
                    item.get("pageUrl"),

                    # RT-LINEAGE: which row this row is a retry of. NULL is a
                    # claim, not a gap-filler: nothing was derived from the
                    # `retry-` id string (SCHEMA_V21 names the measurement).
                    item.get("parentItem"),

                    # M-116: item headers ride sealed like the jar — the dict
                    # can carry Cookie/Authorization/csrf, not just decoration.
                    seal_cookies(json.dumps(item.get("headers"))) if item.get("headers") else None,

                    item["created_at"],

                    item["updated_at"],

                ),

            )

            if not self._transaction_depth:
                self.conn.commit()

            return True

        except sqlite3.IntegrityError:

            return False



    def _item_from_row(self, names, row, *, lean: bool = False) -> dict:
        """One items row in the dict shape every caller already receives.

        RT-JOBS: `lean=True` stops the JSON and sealed-blob decoding. The full
        path unseals the cookie and header blobs per row, which is crypto; the
        two list callers that only read scalars (/api/jobs) were paying it 730
        times and discarding the result.
        """
        d = dict(zip(names, row, strict=True))
        if lean:
            return d

        if d.get("urls"):
            try:
                d["urls"] = json.loads(d["urls"])
            except Exception:
                pass

        if d.get("metadata"):
            try:
                d["metadata"] = json.loads(d["metadata"])
            except Exception:
                d["metadata"] = None

        if d.get("cookies"):
            sealed = unseal_cookies(d["cookies"])
            if sealed is None:
                d["cookies"] = None
            else:
                try:
                    d["cookies"], records = _unpack_cookie_jar(json.loads(sealed))
                    if records is not None:
                        d["cookieRecords"] = records
                except Exception:
                    d["cookies"] = None

        if d.get("headers"): 
            sealed = unseal_cookies(d["headers"])
            if sealed is None:
                d["headers"] = None
            else:
                try:
                    d["headers"] = json.loads(sealed)
                except Exception:
                    d["headers"] = None

        if d.get("request"):
            # RT-STAMP: plaintext JSON (no secret survives stamp_request). A
            # value that will not parse stays as the raw string rather than
            # becoming None — a corrupt stamp is still evidence.
            try:
                d["request"] = json.loads(d["request"])
            except (ValueError, TypeError):
                pass

        if d.get("ackedChunks"):
            try:
                d["ackedChunks"] = json.loads(d["ackedChunks"])
            except Exception:
                d["ackedChunks"] = []
        else:
            d["ackedChunks"] = []

        return d

    def get_item(self, itemId: str) -> Optional[dict]:
        cur = self.conn.execute("SELECT * FROM items WHERE itemId=?", (itemId,))
        row = cur.fetchone()
        if row is None:
            return None
        return self._item_from_row([c[0] for c in cur.description], row)

    def list_items(self, jobId: Optional[str] = None, latest: Optional[int] = None,
                   *, lean: bool = False, status: Optional[str] = None) -> list[dict]:
        """Items oldest-first, in ONE statement.

        RT-JOBS: this used to be `SELECT itemId` followed by get_item() per row.
        Measured on the live hub with 730 rows, that is 731 statements and a
        cookie/header unseal each, and /api/jobs answered in 1.5-2.1 s while the
        console polls every 5 s. `latest=n` keeps the contract (oldest first)
        while returning only the newest n, so a caller can ask for a page
        without getting the history.

        RT-CLIRETRY adds `status`: a caller that wants the dead rows should not
        have to receive the whole table to find them (`failed` is 202 of 656 and
        the console's `/api/jobs` is what the shell reads). With `latest` it means
        the newest n rows OF THAT STATUS — the LIMIT lands after the WHERE — which
        is the page a caller wants; without it, the whole status.
        """
        sql = "SELECT * FROM items"
        params: list = []
        clauses = []
        if jobId:
            clauses.append("jobId=?")
            params.append(jobId)
        if status:
            clauses.append("status=?")
            params.append(status)
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        # created_at is second-resolution and enqueues arrive in bursts (12 rows
        # share one second on the live hub), so the timestamp alone cannot say
        # which of them is newest. rowid is insertion order and makes both the
        # page and the full listing deterministic.
        if latest:
            sql += " ORDER BY created_at DESC, rowid DESC LIMIT ?"
            params.append(max(1, int(latest)))
        else:
            sql += " ORDER BY created_at ASC, rowid ASC"
        cur = self.conn.execute(sql, tuple(params))
        names = [c[0] for c in cur.description]
        rows = [self._item_from_row(names, row, lean=lean) for row in cur.fetchall()]
        if latest:
            rows.reverse()
        return rows

    def queue_summary(self, reason_limit: int = 12, host_window: int = 1500,
                      since: Optional[str] = None) -> dict:
        """Table-wide queue shape, for the cards — no row leaves the database.

        RT-SUMMARY: the console renders twenty rows and seven totals. The totals
        were being derived from whatever /api/jobs happened to hand over, so a
        page and a table disagreed about what "Failed" meant the moment the
        table outgrew one response. These are SQL aggregates: they are the whole
        table by construction.

        RT-BUILDTAG: `since` is this process's boot instant. The table outlives
        the build that wrote most of it, and three times on 2026-12-16 a count
        here read as a live defect and turned out to be history — `startedAt`
        missing on 544 of 645 rows, `route` missing on 471 rows / 17.5 GB, and
        seven `hub-offline/http-410` rows, all three of them true only of rows
        written before the current build booted. With a denominator the screen
        can say "this build wrote 53 of 650" and every other number is placed.
        """
        status_counts = {row[0]: row[1] for row in self.conn.execute(
            "SELECT status, COUNT(*) FROM items GROUP BY status").fetchall()}
        total = sum(status_counts.values())
        # LockedConnection hands back a CursorProxy, which is not iterable: every
        # read here goes through fetchall()/fetchone() on purpose.
        # RT-WAITING: the age must be MIN over the UNPRESENTED rows only. With a
        # bare MIN(created_at) it read the oldest queued row of any kind, so the
        # console and `hub status` printed "oldest URL waiting for a browser"
        # beside a number that belonged to a URL a browser already held. Live
        # shape when this was caught: the reading was 6m 7s while all 9 queued
        # rows were clearnet cdn.gff.network/p/... files, 4 already presented —
        # i.e. the clock described work nobody was waiting on. Scoping the CASE
        # also makes NULL mean something: every queued URL already handed over is
        # "no browser is being asked", not "waiting 0s".
        waiting = self.conn.execute(
            "SELECT SUM(CASE WHEN presentedAt IS NULL THEN 1 ELSE 0 END), "
            "SUM(CASE WHEN presentedAt IS NOT NULL THEN 1 ELSE 0 END), "
            "CAST(strftime('%s','now') - strftime('%s', "
            "MIN(CASE WHEN presentedAt IS NULL THEN created_at END)) AS INTEGER) "
            "FROM items WHERE status='queued'"
        ).fetchone()
        # reason_limit is per status: one flat top-N would let a wall of 155
        # http-410 failures crowd every expired reason out of the list.
        reasons = []
        class_counts = {}
        for status in ("failed", "expired"):
            for row in self.conn.execute(
                "SELECT status, errorClass, errorCode, COUNT(*) FROM items "
                "WHERE status = ? AND IFNULL(errorClass,'') <> '' "
                "GROUP BY status, errorClass, errorCode ORDER BY COUNT(*) DESC LIMIT ?",
                (status, max(1, int(reason_limit)))).fetchall():
                reasons.append({"status": row[0], "errorClass": row[1],
                                "errorCode": row[2], "count": row[3]})
            # The codes do not always aggregate (67 library-cleanup rows each
            # name their own file), so the class roll-up travels alongside and
            # the caller drops to it when no single code repeats.
            class_counts[status] = [
                {"errorClass": row[0] or "no reason recorded", "count": row[1]}
                for row in self.conn.execute(
                    "SELECT errorClass, COUNT(*) FROM items WHERE status = ? "
                    "GROUP BY errorClass ORDER BY COUNT(*) DESC LIMIT 3",
                    (status,)).fetchall()
            ]
        # RT-HOSTS: "failures are skyrocketing" is not actionable until a host has
        # a name on it, and the reason list cannot answer it -- 155 http-410 rows
        # say nothing about which host stopped honouring its signed links. sqlite
        # has no urlsplit, so this reads a bounded window per status (newest
        # first) and normalizes in the hub's own host_of, which is pinned to the
        # cross-runtime corpus: the card and the hotlink table speak one host
        # spelling, not two. Ties break on the host name so the card does not
        # shuffle on every poll.
        hosts = {}
        for status in ("failed", "expired"):
            counts = {}
            for row in self.conn.execute(
                "SELECT url FROM items WHERE status = ? "
                "ORDER BY updated_at DESC LIMIT ?",
                (status, max(1, int(host_window)))).fetchall():
                host = host_of(row[0]) or "(no host)"
                counts[host] = counts.get(host, 0) + 1
            hosts[status] = [
                {"host": host, "count": count}
                for host, count in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:3]
            ]
        return {
            "total": total,
            "statusCounts": status_counts,
            "toPresent": int(waiting[0] or 0),
            "atBrowser": int(waiting[1] or 0),
            "oldestUnpresentedAgeSec": (int(waiting[2]) if waiting[2] is not None else None),
            "bytesDone": int(self.conn.execute(
                "SELECT COALESCE(SUM(bytesDone), 0) FROM items").fetchone()[0] or 0),
            # The extension's backpressure gate counted rows by pulling every
            # one of them: 546 KB and 1.5-2.1 s to compute a number SQL answers
            # in one COUNT.
            "activeBacklog": sum(status_counts.get(name, 0) for name in ACTIVE_BACKLOG_STATUSES),
            # RT-EXPIREWHERE: where a minted link actually dies, which is the
            # fact that settles the worker-width argument and was only ever in a
            # notebook. Measured 2026-12-16 on the live table: all 33 expired
            # rows carry `startedAt`, so not one link died waiting for a thread —
            # they were claimed and then answered http-410. `_max_workers_from_env`
            # justifies the default width with the opposite claim, so the table
            # now states which is true instead of leaving it to a comment.
            "expiry": self.expiry_where(),
            # RT-BUILDTAG: the boot instant and how much of the table this build
            # actually wrote. `None` when the caller has no boot to report, so
            # the CLI prints no sentence rather than a zero it cannot support.
            "bootAt": since,
            "rowsSinceBoot": (int(self.conn.execute(
                "SELECT COUNT(*) FROM items WHERE created_at >= ?",
                (since,)).fetchone()[0] or 0) if since else None),
            # RT-ROUTE: the aggregate the hidden-pull rule exists to answer —
            # how many pulls left the house on the home line versus out the
            # exit. Rows the stamp never reached group under '(unstamped)' and
            # are NOT counted as home: on the live table that is 1035 of 1037
            # rows, and calling them home would be a claim with no evidence.
            "routes": {str(row[0]): row[1] for row in self.conn.execute(
                "SELECT IFNULL(route,'(unstamped)') AS hop, COUNT(*) FROM items "
                "GROUP BY hop ORDER BY COUNT(*) DESC LIMIT 8").fetchall()},
            # RT-OFFEREDREAD: the offer beside the service, same shape, same
            # silence group. `routes` alone cannot answer the hidden-pull
            # question twice over: a 'direct' row does not name the exit it
            # skipped, and a 'home' row cannot be told from "no exit existed".
            # '(unoffered)' is V20's own silence — rows written before the
            # column existed, which are evidence of nothing.
            "offered": {str(row[0]): row[1] for row in self.conn.execute(
                "SELECT IFNULL(offeredProxy,'(unoffered)') AS hop, COUNT(*) "
                "FROM items GROUP BY hop ORDER BY COUNT(*) DESC "
                "LIMIT 8").fetchall()},
            # RT-ROUTE-AUDIT: coverage for the line above, in rows and bytes.
            "routeAudit": self.route_audit(),
            "reasons": reasons,
            "classCounts": class_counts,
            # RT-HOSTS: "failures are skyrocketing" is not actionable until a
            # host has a name on it. sqlite has no urlsplit, so this reads a
            # bounded window of the status's own rows (newest first) and splits
            # the URL in Python. hostWindow says how far back the claim reaches:
            # a card that says "publisher-media.gff.media ×212" without that is a
            # number the operator will read as table-wide.
            "hosts": hosts,
            "hostWindow": int(host_window),
        }

    def host_throughput(self, window: int = 1500, rows_per_host: int = 20,
                       limit_hosts: int = 8, host: Optional[str] = None) -> dict:
        """What each host actually delivered, from the rows that were timed.

        RT-THRUHIST. `throughput_mbps` (telemetry.py:65) is a five-second
        in-memory deque pruned at telemetry.py:60 and fed by exactly one caller
        (jobs.py:174, chunk-sized, no host attached), so the hub can say what it
        is doing right now and nothing about what a host averaged last night —
        and that window is gone on restart, which is when the question actually
        gets asked. This is read-side: no hot path, no new table.

        The inputs are already on the row. `bytesDone` and `durationMs` (V19) are
        written by the worker as RUN time, not queue-plus-run. Only rows carrying
        both are timed and the subset is disclosed rather than averaged away:
        measured 2026-12-16 on the live table, **114 of 650 rows carry a
        duration**, so an average over "every row" would be an average over the
        timed subset wearing the whole table's clothes. Median, not mean, because
        one circuit-drop retry at 4 KB/s should not move the answer a host earns
        over fifty pulls. Host spelling is the hub's own `host_of`, the same one
        the failure cards use, so one host has one name on the screen.

        RT-THRUALL adds the same host's DEAD tries beside the landed rate. The
        items table can only describe what landed — teardown zeroes `bytesDone`
        on a row that did not — so a host whose pulls all die at 1 Kbps answers
        `mbps: None` here while its own trail holds a truthful rate. The two
        numbers are printed together and never averaged into each other.
        """
        window = max(1, int(window))
        rows_per_host = max(1, int(rows_per_host))
        limit_hosts = max(1, int(limit_hosts))
        # Accept either spelling: `hub throughput one.test` and
        # `hub throughput https://one.test/a.mp4` name the same host.
        want = (normalize_host(host_of(str(host).strip()) or str(host).strip())
                .lower() if host else "")
        # LockedConnection hands back a CursorProxy, so fetchall() before looping.
        rows = self.conn.execute(
            "SELECT url, bytesDone, durationMs FROM items "
            "ORDER BY updated_at DESC LIMIT ?", (window,)).fetchall()
        # RT-THRUALL. The items table can only report the rate of the winners:
        # `durationMs` is written for every try by the same clock as the attempt
        # trail (app.py:1640, RT-DURATION), but teardown zeroes `bytesDone` on
        # anything that did not land — measured 2026-12-16 on the live table:
        # 128 rows carry a duration and no bytes, and of the 84 rows carrying
        # both, 84 of 84 are status 'complete'. The trail keeps the bytes each
        # try actually reported before the zero, so `attempts` holds 114 timed
        # rows where `items` holds 84, and it is the only place a host whose
        # pulls all die has a rate at all. Same window, same rows-per-host cap,
        # newest-first — both numbers are sampled the same way or they are not
        # comparable on one line.
        try_rows = self.conn.execute(
            "SELECT i.url AS url, a.bytesDone AS bytesDone, a.ms AS ms "
            "FROM attempts a JOIN items i ON i.itemId = a.itemId "
            "ORDER BY a.finishedAt DESC LIMIT ?", (window,)).fetchall()

        def _median(values):
            if not values:
                return None
            ordered = sorted(values)
            mid = len(ordered) // 2
            if len(ordered) % 2:
                return ordered[mid]
            return (ordered[mid - 1] + ordered[mid]) / 2.0

        totals: dict = {}
        for url, bytes_done, duration_ms in rows:
            name = host_of(url) or "(no host)"
            if want and name.lower() != want:
                continue
            entry = totals.setdefault(name, {"host": name, "pulls": 0, "timed": 0,
                                             "bytes": 0, "rates": []})
            entry["pulls"] += 1
            moved = int(bytes_done or 0)
            entry["bytes"] += moved
            if duration_ms and int(duration_ms) > 0 and moved > 0:
                entry["timed"] += 1
                if len(entry["rates"]) < rows_per_host:
                    # Megabits per second, the unit the operator quotes a link in.
                    entry["rates"].append(
                        moved * 8.0 / (int(duration_ms) / 1000.0) / 1_000_000.0)

        tries: dict = {}
        for url, bytes_done, ms in try_rows:
            name = host_of(url) or "(no host)"
            if want and name.lower() != want:
                continue
            entry = tries.setdefault(name, {"tries": 0, "timed": 0, "rates": []})
            entry["tries"] += 1
            moved = int(bytes_done or 0)
            if ms and int(ms) > 0 and moved > 0:
                entry["timed"] += 1
                if len(entry["rates"]) < rows_per_host:
                    entry["rates"].append(
                        moved * 8.0 / (int(ms) / 1000.0) / 1_000_000.0)

        # A host that has only ever died still belongs on the list: its rows may
        # have scrolled out of the items window while its trail did not, and
        # "no rate" would then read as "never tried" instead of "never landed".
        for name, try_entry in tries.items():
            entry = totals.setdefault(name, {"host": name, "pulls": 0, "timed": 0,
                                             "bytes": 0, "rates": []})
            rates = try_entry["rates"]
            entry["tries"] = try_entry["tries"]
            entry["timedTries"] = try_entry["timed"]
            entry["tryMbps"] = (round(_median(rates), 3) if rates else None)
            entry["tryMbpsLow"] = (round(min(rates), 3) if rates else None)
            entry["tryMbpsHigh"] = (round(max(rates), 3) if rates else None)

        ranked = [entry for entry in totals.values()
                  if entry["pulls"] or entry.get("tries")]
        # Bytes first because "why is the library slow" is a volume question;
        # the name only breaks a tie, so the list does not shuffle between polls.
        ranked.sort(key=lambda entry: (-entry["bytes"], entry["host"]))
        hosts = []
        for entry in ranked[:limit_hosts]:
            rates = entry["rates"]
            hosts.append({"host": entry["host"], "pulls": entry["pulls"],
                          "timed": entry["timed"], "bytes": entry["bytes"],
                          "mbps": (round(_median(rates), 3) if rates else None),
                          "mbpsLow": (round(min(rates), 3) if rates else None),
                          "mbpsHigh": (round(max(rates), 3) if rates else None),
                          "tries": int(entry.get("tries") or 0),
                          "timedTries": int(entry.get("timedTries") or 0),
                          "tryMbps": entry.get("tryMbps"),
                          "tryMbpsLow": entry.get("tryMbpsLow"),
                          "tryMbpsHigh": entry.get("tryMbpsHigh")})
        return {"hosts": hosts,
                "window": window,
                # The window is the whole window even when `host` narrows the
                # list, so the coverage line cannot be read as host-wide.
                "windowRows": len(rows),
                "timedRows": sum(1 for _, b, d in rows
                                    if d and int(d) > 0 and int(b or 0) > 0),
                "durationRows": sum(1 for _, _, d in rows if d and int(d) > 0),
                "tryRows": len(try_rows),
                "timedTryRows": sum(1 for _, b, m in try_rows
                                    if m and int(m) > 0 and int(b or 0) > 0),
                "rowsPerHost": rows_per_host,
                "filtered": bool(want),
                "generatedAt": _utcnow_iso()}

    def route_audit(self, recent: int = 50) -> dict:
        """How much of the table can say which hop served it, in rows and bytes.

        RT-ROUTE-AUDIT. `routes` answers "what did the stamped rows use?" and says
        nothing about coverage, so on the live table it printed
        `hops engine 12, tor:9055 5 | 540 unstamped` — a line where 540 silence rows
        sit beside 17 real answers, and the operator cannot tell whether the hub
        mostly used the engine or mostly never recorded anything. The count that
        actually answers "did my bytes leave through the exit?" splits by whether the
        row ever pulled a byte: a `queued` row that was cancelled never touched the
        network and its missing stamp is not a gap in the audit, while a `complete`
        row with 90 MB in it and no route is a real hole — measured 2026-12-16,
        **426 of 557 rows moved bytes with no hop recorded, 424 of them complete,
        18.4 GB of the table's 18.5 GB**. Only 1 moved row is stamped.

        Bytes, not just rows, because that is the claim being made: 967.8 KB of
        18.5 GB attributed is a coverage number, and a row count hides it behind the
        many small rows.

        RT-EGRESS-TRUTH adds the two fields that answer the actual question — of the
        bytes that ARE attributed, how many never touched the exit? `route` stores
        `engine` for a widepipe run, and that word is not a hop the hub chose:
        lane3_widepipe.py:322-327 says so in its own comment — "widepipe_segments.py
        has zero proxy references, so the segment fetcher and the engine both open
        their own sockets and, under hidden pull, that is the home line by default".
        `home` and `direct` are the same disclosure in the lanes' own vocabulary
        (`_hop_word` renders `direct` as `bypassed`). Measured 2026-12-16 with
        hidden_pull on: `engine` 15 rows / 1,322,697,054 bytes against
        `socks5h://127.0.0.1:9055` 8 rows / 991,017 bytes — **99.93 % of the
        attributed bytes rode a socket hidden_pull cannot cover**, and the console
        still read `(hidden)`.
        """
        row = self.conn.execute(
            "SELECT"
            " SUM(CASE WHEN IFNULL(route,'') <> '' THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') =  '' THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') <> '' AND IFNULL(bytesDone,0) > 0 THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') =  '' AND IFNULL(bytesDone,0) > 0 THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') <> '' THEN IFNULL(bytesDone,0) ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') =  '' THEN IFNULL(bytesDone,0) ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') IN ('engine','home','direct')"
            "     THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(route,'') IN ('engine','home','direct')"
            "     THEN IFNULL(bytesDone,0) ELSE 0 END)"
            " FROM items").fetchone()
        keys = ("stamped", "unstamped", "movedStamped", "movedUnstamped",
                "bytesStamped", "bytesUnstamped", "rowsUnproxied", "bytesUnproxied")
        out = dict(zip(keys, [int(value or 0) for value in (row or ())])) or {
            key: 0 for key in keys}
        # RT-RECENTHOP: every lifetime figure above reads a table that is mostly
        # older than the fix being reported on. Measured 2026-12-16, live:
        # `536 unstamped, of which 425 pulled bytes (18.0 GB)` and
        # `unproxied 3.3 GB on 56 row(s)` — and the newest of the 7 `hub-offline`
        # /`http-410` cohort is dated 2026-12-14 while RT-ROUTE (the stamp) and
        # RT-WIDEPIPE-SOCKS (the child's proxy) both merged after it. Those lines
        # therefore could never go green: a diagnostic that reports history in the
        # present tense tells the operator nothing about whether the thing they
        # paid for works. This window answers the live question — of the last
        # `recent` rows that actually MOVED bytes, how many carry a hop and how
        # many still ride a hop with no exit proof — and it is a window, not a
        # redefinition: the lifetime numbers above are untouched.
        # window answers the live question — of the last `recent` rows that actually
        # MOVED bytes, how many carry a hop and how many still ride a hop with no
        # exit proof — and it is a window, not a redefinition: the lifetime numbers
        # above are untouched.
        #
        # Ordered by `rowid`, not `updated_at`, for two reasons. The lifetime query
        # here only touches `route` and `bytesDone`, and one of its own tests hands
        # it a three-column hand-built `items` table; a dependency on `updated_at`
        # turned that tolerance into an OperationalError (caught, not assumed).
        # `rowid` is insertion order, so "the newest rows" means the newest ITEMS —
        # which is what the question asks. Ordering by `updated_at` would let one
        # still-running 266 MB pull keep bumping into the window and crowd the
        # newest rows out of it.
        try:
            recent_row = self.conn.execute(                "SELECT COUNT(*),"
                " SUM(CASE WHEN IFNULL(route,'') <> '' THEN 1 ELSE 0 END),"
                " SUM(CASE WHEN IFNULL(route,'') IN ('engine','home','direct')"
                "     THEN 1 ELSE 0 END)"
                " FROM (SELECT route FROM items WHERE IFNULL(bytesDone,0) > 0"
                "       ORDER BY rowid DESC LIMIT ?)",
                (max(1, int(recent)),)).fetchone()
        except self.conn.Error:
            recent_row = None
        for key, value in zip(("recentMoved", "recentStamped", "recentUnproxied"),
                              tuple(recent_row or ()) + (0, 0, 0)):
            out[key] = int(value or 0)
        return out

    def list_active_items(self) -> list[dict]:
        """Rows that still hold their final name, decoded in one cursor read."""
        cur = self.conn.execute(
            "SELECT * FROM items WHERE status NOT IN ('complete','failed','expired','cancelled')"
        )
        names = [column[0] for column in cur.description]
        return [self._item_from_row(names, row) for row in cur.fetchall()]

    # ------------------------------------------------------ presentation

    def _unpresented_where(self, browser=None):
        """SQL fragment routing a batch to the browser that can open it.

        RT-PRESENT: the operator's rule is dark web -> Tor, everything else ->
        Chrome. LIKE on the url is crude but honest: a .onion label cannot
        resolve off-Tor, so it needs no DNS to route on, and a path that happens
        to contain ".onion" only misroutes a clearnet URL to the Tor batch — the
        slower answer, never a leak.
        """
        want = (browser or "").strip().lower()
        if want in ("tor", "onion"):
            return " AND lower(items.url) LIKE '%.onion%'", ()
        if want in ("chrome", "clearnet", "browser"):
            return " AND lower(items.url) NOT LIKE '%.onion%'", ()
        return "", ()

    def list_unpresented(self, limit: int = 3, browser=None) -> list[dict]:
        """FIFO batch of queued URLs no browser has been given yet.

        The hub cannot mint these links itself: measured 2026-12-14 on a
        justthegays.tv video page fetched over Tor, the HTML carried 374 KB and
        47 CDN strings but zero m3u8 and zero src — the signed play URL is
        JS-born. Bounded by limit on purpose: 178 tabs at once is the failure
        mode being avoided, not the goal.
        """
        clause, params = self._unpresented_where(browser)
        rows = self.conn.execute(
            "SELECT items.itemId FROM items WHERE items.status IN ('queued','paused') "
            "AND items.presentedAt IS NULL" + clause +
            " ORDER BY items.created_at ASC LIMIT ?", tuple(params) + (max(1, int(limit)),)
        ).fetchall()
        out = []
        for (iid,) in rows:
            item = self.get_item(iid)
            if item:
                out.append(item)
        return out

    def count_unpresented(self, browser=None) -> int:
        """How many stored URLs are waiting to be presented — the queued tally.
        Paused (RT-DISPENSE) rows are waiting too; the tally and list_unpresented
        must answer for the same set or the console counts one queue and the
        browser is handed another."""
        clause, params = self._unpresented_where(browser)
        row = self.conn.execute(
            "SELECT COUNT(*) FROM items WHERE status IN ('queued','paused') AND presentedAt IS NULL"
            + clause, params).fetchone()
        return int(row[0]) if row else 0

    def expiry_where(self) -> dict:
        """Split the dead signed links by where they died: pulling or queued.

        RT-EXPIREWHERE. A minted link has a life measured in minutes, and the
        pool width decides how much of that life the queue eats. The claim in
        `_max_workers_from_env` is that links die while they WAIT; the table has
        never agreed — measured 2026-12-16, **33 of 33** expired rows carry
        `startedAt`, so all of them were claimed and died mid-answer, and 0 died
        in the queue. `startedAt` is stamped by the pump (`app.py:1293`) and is
        present on every row the current build has touched, so a null here means
        genuinely never started, not a missing writer: 0 of the 48 rows created
        since this process started are missing it.

        RT-DEADTOLL: the population is the dead-link CAUSE, not the `expired`
        status. Measured 2026-12-16 on the live table, 56 rows carry a link that
        the origin answered Gone — `status='expired'` x45, plus **7 filed
        `hub-offline` and 4 filed `expired-url` under `status='failed'`**, all
        with `errorCode` containing `http-410`. Those 11 are the pre-RT-4XX
        writer, which guessed `hub-offline` for every 4xx (lane2_direct.py:50-54),
        so the same death arrived under two classes and the tally keyed on the
        status saw 45. `LIKE '%410%'` is too loose to use here: the live corpus
        holds `no widepipe engine configured for ip410264927.ahcdn.com`, which is
        an engine config complaint wearing a 410 by substring. The 11 come from
        two writers both fixed on 2026-12-14: RT-4XX stopped calling an answered
        status `hub-offline` (7 rows), and until `expire_item` grew a producer
        nothing set `expired` at all, so a correctly-classed 410 still filed
        `failed` (4 rows) — jobs.py:340-345 records that era.

        And `whileQueued` is a zero that needs a witness. `startedAt` and
        `durationMs` are present on exactly the same **114 of 650** rows, so they
        are one writer's stamps and either witnesses the other; a dead row with
        neither has no evidence either way. All 11 of those extra dead rows have
        neither, so reading `whileQueued == 0` as "none died waiting" was the
        build-age error again — 45 is a count of stamped deaths, not of all of
        them, and the pool cannot be cleared on that. `unwitnessed` counts them
        separately instead of folding them into `whileQueued`, because folding
        would assert the opposite of what the row supports.
        """
        row = self.conn.execute(
            "SELECT COUNT(*),"
            " SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN status = 'expired' AND IFNULL(startedAt, '') <> ''"
            " THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN status = 'expired' AND IFNULL(startedAt, '') = ''"
            " THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN status <> 'expired' THEN 1 ELSE 0 END),"
            " SUM(CASE WHEN IFNULL(startedAt, '') = '' AND durationMs IS NULL"
            " THEN 1 ELSE 0 END)"
            f" FROM items WHERE {DEAD_LINK_CAUSE_WHERE}").fetchone()
        return {"expired": int(row[1] or 0),
                "afterStart": int(row[2] or 0),
                "whileQueued": int(row[3] or 0),
                # `dead` is the whole cause population; `expired` stays the
                # status bucket so RT-EXPIREWHERE's existing reading is not
                # silently redefined. `dead - expired == filedElsewhere`.
                "dead": int(row[0] or 0),
                "filedElsewhere": int(row[4] or 0),
                "unwitnessed": int(row[5] or 0)}

    def final_names(self) -> list:
        """Every landed name this table claims, for the disk audit.

        RT-NAMEAUDIT: the audit needs the claim set without shipping 650 rows,
        and `finalName` is what `DiskManager.final_path()` resolves (disk.py:344),
        so it — not `partPath` — is the name a file must match to be claimed.
        Duplicates are kept: two rows may legitimately name the same file in
        different subdirs, and the audit matches on name, not path.
        """
        return [row[0] for row in self.conn.execute(
            "SELECT finalName FROM items "
            "WHERE finalName IS NOT NULL AND finalName <> ''").fetchall()]

    def name_repair_candidates(self, limit: int = 200) -> list:
        """Complete rows whose landed name carries no extension.

        RT-NAMEFIX. `complete` only: a `failed` row's file may be a `.part` that
        never got renamed, and renaming that would strand it away from
        `partPath`. Ordered oldest first because the residue is a dated artifact
        (every live one predates the 2026-12-14 sniffer) and a partial run should
        still be the same set. Columns are listed by hand, as the rest of this
        module does — there is no row factory on the connection.
        """
        rows = self.conn.execute(
            "SELECT itemId, finalName, jobId, bytesDone FROM items "
            "WHERE status = 'complete' AND finalName IS NOT NULL "
            "AND finalName <> '' AND finalName NOT LIKE '%.%' "
            "ORDER BY created_at ASC, rowid ASC LIMIT ?",
            (max(1, int(limit)),)).fetchall()
        return [{"itemId": row[0], "finalName": row[1], "jobId": row[2],
                 "bytesDone": int(row[3] or 0)} for row in rows]

    def page_rollup(self, limit: int = 20, order: str = "payloads") -> dict:
        """Payloads grouped by the page they were scraped from.

        RT-PAGESBAD: `order="dead"` puts the tabs that lost the most first. The
        default order answers "which scrape was biggest", and on the live table
        that is a list of successes — the five largest pages are all 100 %
        complete (thatpervert 21/21, faphouse 17/17, clips4sale 12/12 x3), so the
        operator asking "which tab went wrong" has to scroll past every page that
        worked. Unknown order strings fall back to the default rather than
        raising, because the word arrives from a query string.

        RT-PAGES: the operator's standing question is "which tabs got scraped,
        and how many payloads came out of each?", and the hub already holds the
        answer — measured 2026-12-16, 560 of 636 live rows carry a `pageUrl`,
        spread over 316 distinct pages —
        while no surface said it. `hosts` groups by CDN, which hides the tab: one
        host serves thirty pages, so `failed cdn.gff.network x51` cannot say
        whether the trouble is one bad page or fifty scattered ones.

        Rows with no page URL collapse into one honest bucket rather than
        vanishing: a tally that silently drops 76 of 633 rows is the kind of
        number this repo has already been bitten by.

        RT-PAGES-DEAD: `cancelled` is reported apart from `dead`, not folded in.
        Measured 2026-12-16 on the live table, 112 of 315 pages have no
        completed payload at all, and 37 of those 112 are cancelled on every
        row — an operator abort, not a site refusing. Counting them as losses
        would have made a third of the "dead tabs" look like a crawling failure
        the hub caused, on a corpus where somebody pressed stop.
        """
        rows = self.conn.execute(
            "SELECT COALESCE(NULLIF(pageUrl, ''), '(no page)') AS page,"
            " COUNT(*) AS payloads,"
            " SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END) AS completed,"
            " SUM(CASE WHEN status IN ('expired','failed') THEN 1 ELSE 0 END) AS dead,"
            " SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,"
            " SUM(IFNULL(bytesDone, 0)) AS bytes,"
            " MAX(updated_at) AS lastAt"
            " FROM items GROUP BY page"
            + (" ORDER BY dead DESC, payloads DESC, lastAt DESC"
               if order == "dead" else " ORDER BY payloads DESC, lastAt DESC")
            + " LIMIT ?",
            (max(1, int(limit)),)).fetchall()
        keys = ("page", "payloads", "completed", "dead", "cancelled", "bytes", "lastAt")
        pages = [dict(zip(keys, tuple(row))) for row in rows]
        for page in pages:
            for field in ("payloads", "completed", "dead", "cancelled", "bytes"):
                page[field] = int(page.get(field) or 0)
        total = self.conn.execute(
            "SELECT COUNT(DISTINCT COALESCE(NULLIF(pageUrl, ''), '(no page)'))"
            " FROM items").fetchone()
        return {"pages": pages, "totalPages": int(total[0] if total else 0)}

    def mark_presented(self, item_ids, when=None) -> int:
        """Stamp the hand-off. Only a queued or paused URL that has never been
        presented is marked, so a re-enqueue of a failed item is not silently
        skipped and a double-dispense cannot un-present an in-flight one. A
        paused (RT-DISPENSE) row must take the lease stamp too, or the abandoned
        dispense has no timestamp for reclaim_presented to find.

        The stamp is a lease, not a claim: reclaim_presented() below returns a
        batch to the queue when the browser that was handed it never opened it."""
        stamp = when or _utcnow_iso()
        marked = 0
        for iid in (item_ids or []):
            cur = self.conn.execute(
                "UPDATE items SET presentedAt = ?, updated_at = ? "
                "WHERE itemId = ? AND presentedAt IS NULL AND status IN ('queued','paused')",
                (stamp, stamp, iid))
            marked += int(cur.rowcount or 0)
        self.conn.commit()
        return marked

    def reclaim_presented(self, lease_minutes: int = 30) -> int:
        """Hand a stale presentation back to the queue. Returns rows reclaimed.

        RT-LEASE: presentedAt used to be permanent, which turned the dispense into
        a one-way door. A batch handed to a browser that then died, was closed, or
        simply never opened its tabs left those URLs out of the waiting tally and
        out of list_unpresented forever -- invisible in the queue and never
        dispensed again, which is the same end state as "nothing downloaded" that
        the operator keeps hitting. The console's tally cannot recover either, so
        this runs at the head of /next: asking for work is also the moment stale
        work becomes available again.

        Only a queued row loses the stamp -- an in-flight or terminal row is not a
        lost hand-off -- and ISO stamps compare chronologically at this width, so
        no date parsing happens here.
        """
        minutes = max(1, int(lease_minutes))
        cutoff = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - minutes * 60))
        cur = self.conn.execute(
            "UPDATE items SET presentedAt = NULL "
            "WHERE presentedAt IS NOT NULL AND presentedAt < ? AND status = 'queued'",
            (cutoff,))
        reclaimed = int(cur.rowcount or 0)
        # RT-DISPENSE: a dispensed PAUSED row whose browser never came back with a
        # fresh link is the same lost hand-off, and parking behind a browser that
        # stopped polling is the one-way door this function exists to prevent. It
        # falls back to the queue on the link it already has — worse link, live
        # download, no row invisible forever. Delegated rows stay held for the
        # other machine even when an old presentation lease expires.
        cur = self.conn.execute(
            "UPDATE items SET presentedAt = NULL, status = 'queued' "
            "WHERE presentedAt IS NOT NULL AND presentedAt < ? AND status = 'paused'"
            " AND (errorClass IS NULL OR errorClass != 'delegated')",
            (cutoff,))
        reclaimed += int(cur.rowcount or 0)
        if reclaimed:
            self.conn.commit()
        return reclaimed

    def reclaim_stale_paused(self, age_minutes: int = 30) -> int:
        """Re-queue paused rows that were never presented. Returns rows reclaimed.

        RT-STARVEDPAUSED: a staged plan creates items paused, waiting for a browser
        to mint a fresh link via /remint. If the browser never comes (extension not
        loaded, CDP target gone, operator walked away), the rows sit paused forever:
        presentedAt IS NULL so reclaim_presented never touches them, and the pump
        only selects status='queued'. Measured 2026-12-17 on the live table: 14 rows
        paused since 2026-12-16 21:46 UTC, presentedAt=NULL, never dispensed, never
        released — invisible in the queue, invisible in the tally, rotting.

        This sweep re-queues them after age_minutes so the pump can try them on the
        link they already have. If the link is dead they expire (terminal, visible
        to the operator); if alive they download. Either way they leave the paused
        state instead of accumulating as silent debris.

        Only never-presented rows are touched: a paused row WITH a presentedAt stamp
        is a deferred-mint row the browser is working on, and reclaim_presented
        already handles the case where that browser died. A delegated hold belongs
        to the other machine and is never reclaimed into the local pool.
        """
        minutes = max(1, int(age_minutes))
        cutoff = time.strftime("%Y-%m-%dT%H:%M:%SZ",
                               time.gmtime(time.time() - minutes * 60))
        cur = self.conn.execute(
            "UPDATE items SET status = 'queued' "
            "WHERE status = 'paused' AND presentedAt IS NULL AND created_at < ?"
            " AND (errorClass IS NULL OR errorClass != 'delegated')",
            (cutoff,))
        reclaimed = int(cur.rowcount or 0)
        if reclaimed:
            self.conn.commit()
        return reclaimed

    def update_item(self, itemId: str, _expected_status: Optional[str] = None, **fields) -> bool:

        allowed = {

            "status", "bytesDone", "bytesTotal", "errorClass", "errorCode",

            "retryAttempt", "partPath", "checksum", "finalName", "ackedChunks",

            "proxyBypassed", "priority", "presentedAt",
            # RT-DURATION: the two run-clock columns. Left out of this set they
            # would be dropped by the `continue` below -- the same silent trap
            # that swallowed `lane`, `proxy` and `pageUrl` before it.
            "startedAt", "durationMs",
            # RT-ROUTE: `proxy` was missing from this set, so an enqueue-time
            # proxy written after insert was dropped by the `continue` below —
            # the same silent trap that swallowed `lane` (RT-LANEFACT). `route`
            # is the new fact column: the hop that actually served the bytes.
            # RT-STAMP: `request` is the effective request the hub sent.
            # RT-OFFERED: `offeredProxy` is the exit the hub put on the table,
            # which a 'direct' row otherwise cannot name.
            "proxy", "route", "request", "offeredProxy",
            # RT-REMINT: `url` was the fourth column to hit this trap. A re-minted
            # signed link has to REPLACE the dead URL on the row, and a field
            # missing here is dropped by the `continue` below — so the re-mint
            # would have re-queued the item with the same dead token and looked
            # like a re-mint that never worked.
            "url",
            # RT-PAGE: five more real columns were not in this set at all, so
            # update_item could not write them even by accident -- referer and
            # pageUrl included, which is how a page URL survived the wire, the
            # plan path and the protocol model and then died at the INSERT.
            # cookies/headers/metadata arrive as the caller's dict and are
            # encoded on the way in (RT-COERCE), not passed raw to sqlite.
            "referer", "pageUrl", "cookies", "headers", "metadata",
            # RT-LINEAGE: in the set from its first version, because the trap
            # above is documented twice in this file and cost two columns before
            # it cost anyone a debug session.
            "parentItem",
            # RT-LANEFACT: `lane` used to be missing from this set, so a
            # write-back of the lane that actually ran was silently dropped by
            # the `continue` below — the row kept whatever lane the dispatcher
            # intended even after the manifest escalation or the degraded
            # fallback moved the work to a different lane.
            "lane",
            "engine", "executed", "keyCount", "output", "segmentsFetched", "segmentsSource",

            "updated_at",

        }

        # cookieRecords has no separate SQL column: it shares the sealed
        # cookies envelope. Preserve the existing scope when a caller updates
        # only the legacy map, and honor an explicit empty record list as clear.
        if "cookieRecords" in fields or isinstance(fields.get("cookies"), (dict, list)):
            current = self.get_item(itemId) or {}
            legacy = fields.get("cookies", current.get("cookies"))
            records = fields.get("cookieRecords", current.get("cookieRecords"))
            fields["cookies"] = _pack_cookie_jar(legacy, records)
            fields.pop("cookieRecords", None)

        sets, vals = [], []

        for k, v in fields.items():

            if k not in allowed:

                continue

            # M-113: `allowed` is literal today, so the f-string is safe today;
            # the moment a caller-derived fragment joins the set the statement
            # is injection. Pin the shape: a column name that is not a bare
            # identifier never reaches the SQL.
            if not str(k).isidentifier():
                continue

            # RT-COERCE: three columns store an encoded shape, not the value a
            # caller holds. cookies and headers are sealed exactly the way the
            # INSERT seals them, metadata is JSON, and ackedChunks already
            # followed that rule. Widening the allowlist in RT-PAGE exposed the
            # gap: update_item(cookies={...}) used to be dropped by the
            # `continue` above, and once the column was writable the same call
            # died at parameter binding with "type 'dict' is not supported"
            # (broke an existing test on its first run). A str passes through
            # untouched, so a caller holding the stored blob is not re-encoded.
            if k in ("cookies", "headers") and isinstance(v, (dict, list)):
                v = seal_cookies(json.dumps(v)) if v else None
            elif k == "metadata" and isinstance(v, (dict, list)):
                v = json.dumps(v) if v else None

            sets.append(f"{k}=?")

            vals.append(json.dumps(v) if k == "ackedChunks" else v)

        if not sets:

            return False

        sets.append("updated_at=?")

        vals.append(_utcnow_iso())

        vals.append(itemId)
        where = "itemId=?"
        if _expected_status is not None:
            where += " AND status=?"
            vals.append(_expected_status)

        cur = self.conn.execute(f"UPDATE items SET {', '.join(sets)} WHERE {where}", vals)

        self.conn.commit()
        return cur.rowcount > 0



    # ------------------------------------------------------------- ledger



    def insert_ledger_event(self, ev: dict) -> bool:

        """Idempotent on (ledgerId, stage) — duplicate is a no-op.

        Also dedupes by (jobId, itemId, stage, ts) with last-writer-wins."""

        cur = self.conn.execute(

            "SELECT ledgerId FROM ledger WHERE ledgerId=?", (ev["ledgerId"],)

        ).fetchone()

        if cur is not None:

            return False

        # M-37: the docstring promises idempotence on (ledgerId, stage) and
        # dedupe on (jobId, itemId, stage, ts) with last-writer-wins; the
        # second promise had no code behind it, so a re-sent stage row
        # accumulated forever.

        dup = self.conn.execute(

            "SELECT ledgerId FROM ledger WHERE jobId=? AND itemId=? AND stage=? AND ts=?",

            (ev.get("jobId"), ev.get("itemId"), ev.get("stage"), ev.get("ts")),

        ).fetchone()

        if dup is not None:

            self.conn.execute("DELETE FROM ledger WHERE ledgerId=?", (dup[0],))

        try:

            self.conn.execute(

                "INSERT INTO ledger(ledgerId, jobId, itemId, stage, ts, queueDepth, backpressure, diskLagMs, detail)"

                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",

                (

                    ev["ledgerId"], ev.get("jobId"), ev.get("itemId"), ev["stage"], ev["ts"],

                    ev.get("queueDepth"), ev.get("backpressure"), ev.get("diskLagMs"),

                    json.dumps(ev.get("detail")) if ev.get("detail") else None,

                ),

            )

            self.conn.commit()

            return True

        except sqlite3.IntegrityError:

            return False



    def list_ledger(self, jobId: Optional[str] = None, limit: int = 1000) -> list[dict]:

        if jobId:

            rows = self.conn.execute(

                "SELECT * FROM ledger WHERE jobId=? ORDER BY ts ASC LIMIT ?", (jobId, limit)

            ).fetchall()

        else:

            rows = self.conn.execute(

                "SELECT * FROM ledger ORDER BY ts DESC LIMIT ?", (limit,)

            ).fetchall()

        # Both branches above are `SELECT *`, so the probe and the rows agree;
        # strict turns that from an assumption into a check.
        cols = [d[0] for d in self.conn.execute("SELECT * FROM ledger WHERE 0").description]

        out = []

        for r in rows:

            d = dict(zip(cols, r, strict=True))

            if d.get("detail"):

                try:

                    d["detail"] = json.loads(d["detail"])

                except Exception:

                    pass

            out.append(d)

        return out



    # ------------------------------------------------------------- config



    def config_get(self, key: str) -> Optional[str]:

        row = self.conn.execute("SELECT value FROM config WHERE key=?", (key,)).fetchone()

        return row[0] if row else None



    def config_set(self, key: str, value: str) -> None:

        self.conn.execute(

            "INSERT INTO config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",

            (key, value),

        )

        self.conn.commit()



    # ------------------------------------------------------------- pruning



    def reseal_legacy_secrets(self) -> dict:
        """RT-006: re-seal rows written before M-36/M-116.

        Those rows carry plaintext JSON in the cookie and header columns, so a
        copy of hub.db hands a live CDN grant to whoever holds it. A sealed
        value is base64 and does not start with '{'; anything that parses as
        JSON is legacy. Re-seal in place, and leave the row alone when no key
        is available (fail closed — the app already reads a sealed-only column
        as "no cookies")."""
        stats = {"cookies": 0, "headers": 0, "skipped": 0}
        for column in ("cookies", "headers"):
            rows = self.conn.execute(
                f"SELECT itemId, {column} FROM items "
                f"WHERE {column} IS NOT NULL AND {column} != ''"
            ).fetchall()
            for item_id, value in rows:
                if not str(value).lstrip().startswith(("{", "[")):
                    continue
                sealed = seal_cookies(value)
                if sealed is None:
                    stats["skipped"] += 1
                    continue
                self.conn.execute(
                    f"UPDATE items SET {column} = ? WHERE itemId = ?", (sealed, item_id)
                )
                stats[column] += 1
        if stats["cookies"] or stats["headers"]:
            self.conn.commit()
        return stats

    @staticmethod
    def retention_days(value, default: int = 7) -> int:

        """One resolver for the knob, because three readers had appeared.

        RT-RETAIN: absent means the default, not "keep forever" — only an explicit
        0 keeps every terminal row. An unparseable value falls back to the default
        rather than to 0, so a typo in config.json cannot silently stop rotating
        while the operator believes the history is pruning.
        """

        if value is None or isinstance(value, bool):

            return int(default)

        try:

            return int(str(value).strip())

        except (TypeError, ValueError):

            return int(default)



    def prune_terminal(self, days: int = 7, keep_events: int = 1000) -> dict:

        """Prune terminal item rows older than `days`; keep last N ledger events.

        RT-RETAIN: the caller passed nothing and `days` was the default 7, so a
        week after the first download the hub began deleting the operator's history
        at boot with no knob, no log line and nothing in the console saying so.
        `days <= 0` now means keep every item row — this table is a download
        library, not a scratch buffer — while the ledger trim still runs, because
        the ledger is queue-pressure samples and grows whether or not rows are kept.
        """

        keep_rows = bool(days) and days > 0

        cutoff = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - days * 86400)) + "Z"

        ids = []

        if keep_rows:

            cur = self.conn.execute(

                "SELECT itemId FROM items WHERE status IN ('complete','failed','expired','cancelled') AND updated_at < ?",

                (cutoff,),

            )

            ids = [r[0] for r in cur.fetchall()]
            if ids:
                placeholders = ",".join("?" for _ in ids)
                # Attempts are history of these items, not orphans to leave
                # behind when the item row is pruned.
                self.conn.execute(
                    f"DELETE FROM attempts WHERE itemId IN ({placeholders})", ids)
                self.conn.execute(
                    f"DELETE FROM items WHERE itemId IN ({placeholders})", ids)

        cur = self.conn.execute(

            "SELECT ledgerId FROM ledger ORDER BY ts DESC LIMIT ?", (keep_events,)

        )

        keep = {r[0] for r in cur.fetchall()}

        self.conn.execute(
            "DELETE FROM ledger WHERE ledgerId NOT IN "
            "(SELECT ledgerId FROM ledger ORDER BY ts DESC LIMIT ?)", (keep_events,))

        # M-37: jobs were never pruned, so the ledger could keep the last 1000
        # events of jobs whose item rows were already gone. Prune the jobs in
        # lockstep: a job with no item rows left is history.

        if keep_rows:

            cur = self.conn.execute(

                "DELETE FROM jobs WHERE created_at < ? AND NOT EXISTS "

                "(SELECT 1 FROM items WHERE items.jobId = jobs.jobId)",

                (cutoff,),

            )

            jobs_pruned = cur.rowcount or 0

        else:

            jobs_pruned = 0

        self.conn.commit()

        return {"itemsPruned": len(ids), "jobsPruned": jobs_pruned,
                "days": days, "keepRows": keep_rows, "ledgerKept": len(keep)}

    def prune_expired(self, statuses=("expired",), keep_events: int = 1000) -> dict:
        """Prune terminal rows by STATUS, not age — RT-PRUNE-EXPIRED.

        `prune_terminal` is age-gated and `retention_days: 0` disables it, so a
        hub that keeps its history forever also keeps every dead link forever.
        The expired backlog (634 expired-url + 67 missing-file + 11 signing-
        expired on the live table) is signal-free: those URLs are gone and will
        never re-succeed. This clears them on demand. `complete` and `failed`
        are NOT in the default set — a failed row may be retryable, a complete
        row is library. Ledger trim runs in lockstep, same as prune_terminal.
        """
        placeholders = ",".join("?" for _ in statuses)
        cur = self.conn.execute(
            f"SELECT itemId FROM items WHERE status IN ({placeholders})",
            tuple(statuses),
        )
        ids = [r[0] for r in cur.fetchall()]
        if ids:
            placeholders = ",".join("?" for _ in ids)
            self.conn.execute(
                f"DELETE FROM attempts WHERE itemId IN ({placeholders})", ids)
            self.conn.execute(
                f"DELETE FROM items WHERE itemId IN ({placeholders})", ids)
        cur = self.conn.execute(
            "DELETE FROM jobs WHERE NOT EXISTS "
            "(SELECT 1 FROM items WHERE items.jobId = jobs.jobId)")
        jobs_pruned = cur.rowcount or 0
        cur = self.conn.execute(
            "SELECT ledgerId FROM ledger ORDER BY ts DESC LIMIT ?", (keep_events,))
        keep = {r[0] for r in cur.fetchall()}
        self.conn.execute(
            "DELETE FROM ledger WHERE ledgerId NOT IN "
            "(SELECT ledgerId FROM ledger ORDER BY ts DESC LIMIT ?)", (keep_events,))
        self.conn.commit()
        return {"itemsPruned": len(ids), "jobsPruned": jobs_pruned,
                "statuses": list(statuses), "ledgerKept": len(keep)}



    def requeue_hub_stopped(self) -> list[dict]:
        """Hand back to the queue the rows whose only failure was that the hub died.

        `reclaim_stale_inflight` marks them `failed / hub-offline /
        'interrupted: hub stopped'`, and that is the truthful label for the row but
        the wrong verdict for the operator: nothing about the host refused anything,
        the process holding the socket was restarted. Measured on the live hub
        2026-12-16, four such rows sat `failed` carrying 215,156,224 bytes between
        them — bandwidth already pulled through the exit, all of it needing a manual
        Retry after a restart the operator themselves asked for.

        Requeueing before the startup sweep is what makes the retry cheap rather
        than merely automatic: the sweep keeps the `.part` of every NON-terminal row
        (`__main__` builds `keep` from exactly that), so a requeued row resumes from
        its `bytesDone` instead of Range-ing from 0. bytesDone is deliberately left
        in place — the row is queued with its progress, not reset.

        The selector is the whole safety story. It matches a `failed` row only while
        it still carries the exact class AND code the boot reclaim wrote, so a row
        that has since been retried (either code overwritten by the new attempt) or
        failed for a site reason (http-410 under the same hub-offline class) is not
        resurrected, and a second boot cannot loop on the same row because it is no
        longer `failed`. `paused` rows are user intent and never match.
        """
        rows = self.conn.execute(
            "SELECT itemId, IFNULL(bytesDone, 0) FROM items"
            " WHERE status='failed' AND errorClass='hub-offline'"
            "   AND errorCode='interrupted: hub stopped'"
            " ORDER BY created_at ASC").fetchall()
        if not rows:
            return []
        now = _utcnow_iso()
        out = []
        for iid, moved in rows:
            self.conn.execute(
                "UPDATE items SET status='queued', errorClass=NULL, errorCode=NULL,"
                " updated_at=? WHERE itemId=?", (now, iid))
            out.append({"itemId": iid, "bytesDone": int(moved or 0)})
        self.conn.commit()
        return out

    def reclaim_stale_inflight(self, before: Optional[str] = None) -> list[str]:

        """Mark items stranded mid-download by a dead hub process as failed.

        Workers re-pick only queued rows, so in-flight rows a stopped hub left
        behind never advance; paused rows carry user intent and stay put.
        """

        query = "SELECT itemId FROM items WHERE status IN ('downloading','connecting','resuming')"

        args = [before] if before else []

        if before:

            query += " AND updated_at < ?"

        ids = [r[0] for r in self.conn.execute(query, args).fetchall()]

        for iid in ids:

            self.conn.execute(

                "UPDATE items SET status='failed', errorClass='hub-offline',"

                " errorCode='interrupted: hub stopped', updated_at=? WHERE itemId=?",

                (_utcnow_iso(), iid),

            )

        if ids:

            self.conn.commit()

        return ids



    def close(self) -> None:

        try:

            self.conn.close()

        except Exception:

            pass

