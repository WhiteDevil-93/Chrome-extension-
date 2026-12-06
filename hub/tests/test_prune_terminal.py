"""M-37 / CursorProxy regression.

prune_terminal reads `rowcount` off the locked connection's cursor proxy. The
proxy forwarded description/execute/fetchone/fetchall and nothing else, so the
attribute did not exist and every hub start died in prune_terminal before
listening — while every suite stayed green because nothing called it.
"""

from hub.db import HubDB


def test_prune_terminal_reads_rowcount_off_the_cursor_proxy(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    db.conn.execute(
        "INSERT INTO jobs(jobId, created_at, updated_at, lane, priority, namingHint, source,"
        " downloadRoot, idempotency_key) VALUES (?,?,?,?,?,?,?,?,?)",
        ("old-job", "2000-01-01T00:00:00Z", "2000-01-01T00:00:00Z", "lane1", 0, "", "", "", "key-old")
    )
    db.conn.execute(
        "INSERT INTO jobs(jobId, created_at, updated_at, lane, priority, namingHint, source,"
        " downloadRoot, idempotency_key) VALUES (?,?,?,?,?,?,?,?,?)",
        ("fresh-job", "2999-01-01T00:00:00Z", "2999-01-01T00:00:00Z", "lane1", 0, "", "", "", "key-fresh")
    )
    item_cols = ("itemId, jobId, url, urls, lane, status, bytesDone, bytesTotal,"
                 " errorClass, errorCode, retryAttempt, partPath, checksum, finalName,"
                 " ackedChunks, created_at, updated_at")
    placeholders = "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    db.conn.execute(
        f"INSERT INTO items({item_cols}) VALUES {placeholders}",
        ("gone-item", "old-job", "https://cdn.test/a.mp4", "[]", "lane1", "complete",
         1, 1, None, None, 0, None, None, None, None,
         "2000-01-01T00:00:00Z", "2000-01-01T00:00:00Z")
    )
    db.conn.execute(
        f"INSERT INTO items({item_cols}) VALUES {placeholders}",
        ("kept-item", "fresh-job", "https://cdn.test/b.mp4", "[]", "lane1", "complete",
         1, 1, None, None, 0, None, None, None, None,
         "2999-01-01T00:00:00Z", "2999-01-01T00:00:00Z")
    )
    db.conn.commit()

    report = db.prune_terminal(days=7, keep_events=1000)

    assert report["jobsPruned"] == 1
    assert report["itemsPruned"] == 1
    remaining = [r[0] for r in db.conn.execute("SELECT jobId FROM jobs").fetchall()]
    assert remaining == ["fresh-job"]