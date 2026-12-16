"""RT-PAGE2: V18 added the pageUrl column and left the page in the old columns.

Measured 2026-12-15 on a copy of the live `hub.db` (schema 14, 1252 item rows, no
pageUrl column at all): 1084 rows already carry `metadata.pageUrl` and 1102 carry
a `referer`, and the two never disagree (0 rows). Without a backfill, restarting
onto the current build would light up the console's `Re-open page` for rows
created from then on and leave the entire existing corpus — including 712 expired
rows, 57% of the table — permanently dark, which is the opposite of what
RT-PAGE was for.
"""

import pytest

from hub import db as db_module
from hub.db import HubDB

PAGE = "https://example.test/p/alpha"
OTHER = "https://other.test/p/beta"


def _stamp():
    return "2026-12-15T00:00:00Z"


def _item(db, item_id, *, metadata=None, referer=None, page_url=None, status="expired"):
    db.create_job({"jobId": f"job-{item_id}", "created_at": _stamp(),
                   "updated_at": _stamp(), "lane": "server-safe"})
    db.create_item({"itemId": item_id, "jobId": f"job-{item_id}",
                    "url": f"https://cdn.test/{item_id}.mp4", "lane": "server-safe",
                    "status": status, "metadata": metadata, "referer": referer,
                    "pageUrl": page_url, "created_at": _stamp(),
                    "updated_at": _stamp()})
    return item_id


def _page(db, item_id):
    row = db.conn.execute("SELECT pageUrl FROM items WHERE itemId=?",
                          (item_id,)).fetchone()
    return row[0]


def _apply_v18(db, swallow=False):
    """Run SCHEMA_V18 the way _migrate does — split on ';'. Strict by default:
    the runner's except-pass is what lets a broken backfill go unnoticed, so the
    tests do not inherit it unless they are specifically exercising it."""
    for stmt in db_module.SCHEMA_V18.split(";"):
        stmt = stmt.strip()
        if not stmt:
            continue
        try:
            db.conn.execute(stmt)
        except Exception:
            if not swallow:
                raise
    db.conn.commit()


def _backfill_v18(db):
    """Put the table back to its v17 shape, then run the migration over it."""
    db.conn.execute("ALTER TABLE items DROP COLUMN pageUrl")
    db.conn.commit()
    _apply_v18(db)


# --------------------------------------------------------------------- control


def test_control_a_fresh_database_has_the_column_and_keeps_what_it_is_given(tmp_path):
    """Control: on a brand-new database the ALTER is a no-op the runner swallows
    and the backfill UPDATE runs against nothing. If THIS breaks, every claim
    below is about a table shape the hub never actually runs on."""
    db = HubDB(tmp_path / "fresh.db")
    try:
        _item(db, "live", metadata={"pageUrl": PAGE}, referer=OTHER, page_url=PAGE)
        assert _page(db, "live") == PAGE
    finally:
        db.close()


def test_control_the_backfill_actually_fills_a_null_column(tmp_path):
    """The runner swallows OperationalError per statement, so 'no exception' is not
    evidence. This asserts the value arrived."""
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "gone", metadata={"pageUrl": PAGE}, referer=OTHER)
        assert _page(db, "gone") is None      # as written before V18 existed
        _backfill_v18(db)
        assert _page(db, "gone") == PAGE
    finally:
        db.close()


# --------------------------------------------------------------------- the rules


def test_referer_is_the_fallback_when_metadata_names_no_page(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "ref-only", metadata={"site": "faphouse"}, referer=OTHER)
        _backfill_v18(db)
        assert _page(db, "ref-only") == OTHER
    finally:
        db.close()


def test_metadata_wins_over_referer(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "both", metadata={"pageUrl": PAGE}, referer=OTHER)
        _backfill_v18(db)
        assert _page(db, "both") == PAGE
    finally:
        db.close()


def test_an_empty_string_in_metadata_is_not_a_page(tmp_path):
    """NULLIF matters: '' would light up the Re-open button with a link to nowhere."""
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "empty", metadata={"pageUrl": ""}, referer=OTHER)
        _backfill_v18(db)
        assert _page(db, "empty") == OTHER
    finally:
        db.close()


def test_no_page_anywhere_stays_null(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "orphan", metadata=None, referer=None)
        _backfill_v18(db)
        assert _page(db, "orphan") is None
    finally:
        db.close()


def test_a_legacy_non_json_metadata_blob_does_not_abort_the_backfill(tmp_path):
    """The falsifier for the CASE guard. Without JSON_VALID, json_extract over a
    pre-JSON metadata value raises 'malformed JSON' — and _migrate would swallow
    it, so the corpus would keep its dark rows and nobody would notice."""
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "legacy", metadata={"pageUrl": PAGE}, referer=OTHER)
        db.conn.execute("UPDATE items SET metadata=? WHERE itemId='legacy'",
                        ("not-json{",))
        db.conn.commit()
        _backfill_v18(db)
        assert _page(db, "legacy") == OTHER     # fell through to referer
    finally:
        db.close()


def test_an_existing_page_is_never_overwritten_and_a_second_pass_is_quiet(tmp_path):
    """Idempotence falsifier: a re-run must not move a value, so a hand-migrated
    database cannot lose a page the hub already recorded."""
    db = HubDB(tmp_path / "hub.db")
    try:
        _item(db, "kept", metadata={"pageUrl": PAGE}, referer=OTHER, page_url="https://set.test/p")
        _item(db, "fill", metadata={"pageUrl": OTHER}, referer=None)
        db.conn.execute("UPDATE items SET pageUrl=NULL WHERE itemId='fill'")
        db.conn.commit()
        # A re-run in production means the ALTER is swallowed by the runner and
        # only the UPDATE lands, so mirror that exactly.
        for _ in range(2):
            _apply_v18(db, swallow=True)
        assert _page(db, "kept") == "https://set.test/p"
        assert _page(db, "fill") == OTHER
    finally:
        db.close()


# ------------------------------------------------------- the runner, end to end


def test_the_migration_runner_backfills_on_reopen(tmp_path):
    """Not the SQL string alone: drop the v18/v19/v20 columns and their
    schema_version rows, close, and let HubDB's own _migrate — with its
    except-pass — put the database back. If the UPDATE raised, the page stays
    NULL and this fails.

    The DELETE is `>= 18`, not `IN (18, 19)`: _migrate compares one `current`
    (MAX version) against each block, so a row left above the dropped columns
    skips them all — the same trap test_lane_memory documents as ">= 12, not
    = 12". V20 (offeredProxy) is what made that visible here.
    """
    path = tmp_path / "hub.db"
    db = HubDB(path)
    _item(db, "row-a", metadata={"pageUrl": PAGE}, referer=None)
    _item(db, "row-b", metadata=None, referer=OTHER)
    _item(db, "row-c", metadata=None, referer=None)
    db.conn.execute("ALTER TABLE items DROP COLUMN pageUrl")
    db.conn.execute("ALTER TABLE items DROP COLUMN startedAt")
    db.conn.execute("ALTER TABLE items DROP COLUMN durationMs")
    db.conn.execute("ALTER TABLE items DROP COLUMN offeredProxy")
    db.conn.execute("DELETE FROM schema_version WHERE version >= 18")
    db.conn.commit()
    assert db.conn.execute("SELECT MAX(version) FROM schema_version").fetchone()[0] == 17
    db.close()

    again = HubDB(path)
    try:
        assert _page(again, "row-a") == PAGE
        assert _page(again, "row-b") == OTHER
        assert _page(again, "row-c") is None
        versions = {r[0] for r in again.conn.execute(
            "SELECT version FROM schema_version").fetchall()}
        assert {18, 19, 20} <= versions
        # The v19 and v20 columns came back with the same migration pass.
        again.conn.execute(
            "SELECT startedAt, durationMs, offeredProxy FROM items").fetchall()
    finally:
        again.close()


def test_backfill_reaches_the_dead_rows_the_console_offers_to_reopen(tmp_path):
    """The payoff, stated as a shape rather than a number: an expired row that
    knows its page is the row the console's Re-open button is for."""
    db = HubDB(tmp_path / "hub.db")
    try:
        for i in range(5):
            _item(db, f"exp-{i}", metadata={"pageUrl": f"{PAGE}/{i}"},
                  referer=None, status="expired")
        _item(db, "exp-nopage", metadata=None, referer=None, status="expired")
        _backfill_v18(db)
        rows = db.conn.execute(
            "SELECT COUNT(*) FROM items WHERE status='expired' "
            "AND pageUrl IS NOT NULL").fetchone()[0]
        assert rows == 5
    finally:
        db.close()
