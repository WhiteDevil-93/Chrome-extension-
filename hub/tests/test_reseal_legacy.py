"""RT-006: legacy plaintext cookie/header rows are re-sealed at boot.

The rows from 2026-12-04..06 carry raw JSON. A sealed value is base64 and never
starts with '{'. Re-sealing is idempotent and fails closed: without a seal key
the row stays as it is rather than being nulled into unreadability.
"""

import json

import pytest

from hub.db import HubDB


def _item(item_id, **extra):
    row = {"itemId": item_id, "jobId": "j-rt006", "url": "https://x.test/a.mp4",
           "urls": None, "referer": None, "proxy": None, "cookies": None,
           "metadata": None, "headers": None, "priority": 50, "lane": "server-safe",
           "status": "complete", "bytesDone": 0, "bytesTotal": 1,
           "finalName": f"{item_id}.mp4", "partPath": None,
           "created_at": "2026-12-04T15:42:23Z", "updated_at": "2026-12-04T15:42:23Z"}
    row.update(extra)
    return row


@pytest.fixture()
def db(tmp_path):
    database = HubDB(tmp_path / "hub.db")
    database.create_job({"jobId": "j-rt006", "created_at": "2026-12-04T15:42:23Z",
                         "updated_at": "2026-12-04T15:42:23Z", "lane": "server-safe",
                         "priority": 50, "namingHint": None, "source": "test",
                         "downloadRoot": None})
    yield database
    database.conn.close()


def test_a_plaintext_cookie_row_is_resealed(db):
    plain = json.dumps({"CloudFront-Policy": "abc", "_ga": "1"})
    db.create_item(_item("i-plain"))
    # create_item seals on write; a legacy row predates that, so plant plaintext.
    db.conn.execute("UPDATE items SET cookies=? WHERE itemId='i-plain'", (plain,))
    db.conn.commit()

    stats = db.reseal_legacy_secrets()

    assert stats["cookies"] == 1
    stored = db.conn.execute("SELECT cookies FROM items WHERE itemId='i-plain'").fetchone()[0]
    assert not stored.lstrip().startswith("{")
    # and the app reads it back as the original jar
    item = db.get_item("i-plain")
    assert item["cookies"] == json.loads(plain)


def test_a_second_run_finds_nothing(db):
    db.create_item(_item("i-plain"))
    db.conn.execute("UPDATE items SET cookies=? WHERE itemId='i-plain'",
                    (json.dumps({"a": "b"}),))
    db.conn.commit()
    db.reseal_legacy_secrets()

    again = db.reseal_legacy_secrets()

    assert again["cookies"] == 0


def test_an_already_sealed_row_is_untouched(db):
    db.create_item(_item("i-sealed", cookies=json.dumps({"a": "b"})))
    db.reseal_legacy_secrets()
    before = db.conn.execute("SELECT cookies FROM items WHERE itemId='i-sealed'").fetchone()[0]

    db.reseal_legacy_secrets()

    assert db.conn.execute("SELECT cookies FROM items WHERE itemId='i-sealed'").fetchone()[0] == before


def test_headers_are_resealed_too(db):
    db.create_item(_item("i-hdr"))
    db.conn.execute("UPDATE items SET headers=? WHERE itemId='i-hdr'",
                    (json.dumps({"Cookie": "x=1"}),))
    db.conn.commit()
    stats = db.reseal_legacy_secrets()
    assert stats["headers"] == 1
    assert db.get_item("i-hdr")["headers"] == {"Cookie": "x=1"}
