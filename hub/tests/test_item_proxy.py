"""Per-item Tor-exit carrier: schema v1 -> v2 migration, the items row
persisting the proxy, and the row value reaching lane 2's requests dict."""

import sqlite3

from hub.db import SCHEMA_V1, HubDB
from hub.lanes.lane2_direct import _proxies_for


def _seed_v1_db(path):
    """Write a DB the way an old (schema-v1) hub left it on disk."""
    conn = sqlite3.connect(path)
    for stmt in SCHEMA_V1.split(";"):
        stmt = stmt.strip()
        if stmt:
            conn.execute(stmt)
    conn.execute(
        "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (1, '2026-01-01T00:00:00Z')"
    )
    conn.commit()
    conn.close()


def test_v1_db_migrates_and_gains_proxy_column(tmp_path):
    db_path = tmp_path / "hub.db"
    _seed_v1_db(db_path)

    db = HubDB(db_path)

    names = [d[0] for d in db.conn.execute("SELECT * FROM items").description]
    assert "proxy" in names
    versions = [r[0] for r in db.conn.execute("SELECT version FROM schema_version").fetchall()]
    assert 2 in versions


def test_create_item_persists_proxy(tmp_path):
    """The row-level proxy round-trips, and absence stays absence."""
    db = HubDB(tmp_path / "hub.db")
    now = "2026-12-01T00:00:00Z"
    assert db.create_job({
        "jobId": "job-proxy",
        "created_at": now,
        "updated_at": now,
        "lane": "server-safe",
    })

    assert db.create_item({
        "itemId": "item-exits",
        "jobId": "job-proxy",
        "url": "https://example.invalid/a.mp4",
        "proxy": "socks5h://127.0.0.1:9150",
        "lane": "server-safe",
        "status": "queued",
        "created_at": now,
        "updated_at": now,
    })
    assert db.create_item({
        "itemId": "item-direct",
        "jobId": "job-proxy",
        "url": "https://example.invalid/b.mp4",
        "lane": "server-safe",
        "status": "queued",
        "created_at": now,
        "updated_at": now,
    })

    row = db.get_item("item-exits")
    assert row["proxy"] == "socks5h://127.0.0.1:9150"
    assert db.get_item("item-direct")["proxy"] is None

    # the value the lane hands requests — only when env is not standing in
    assert _proxies_for(row) == {
        "http": "socks5h://127.0.0.1:9150",
        "https": "socks5h://127.0.0.1:9150",
    }


def test_env_fallback_still_applies(monkeypatch):
    """An item with no proxy of its own still routes through the hub-wide exit."""
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", "127.0.0.1:9123")
    # A bare host is normalized to socks5h (resolve the target through the proxy),
    # which is what an .onion name needs — a plain socks5:// would not resolve it.
    assert _proxies_for({"url": "https://example.invalid/a.mp4"}) == {
        "http": "socks5h://127.0.0.1:9123",
        "https": "socks5h://127.0.0.1:9123",
    }
    # the item's own exit wins over the hub-wide one
    assert _proxies_for({
        "proxy": "socks5h://127.0.0.1:9150",
    }) == {"http": "socks5h://127.0.0.1:9150", "https": "socks5h://127.0.0.1:9150"}
    monkeypatch.delenv("ABL_HUB_SOCKS_PROXY", raising=False)
    assert _proxies_for({"url": "https://example.invalid/a.mp4"}) is None


def test_enqueue_carries_proxy_into_the_row(tmp_hub, pair_token):
    """The wire field survives protocol -> JobManager -> the items row."""
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-proxy-wire",
        "items": [
            {
                "itemId": "item-via-exit",
                "url": "http://127.0.0.1:1/a.mp4",
                "proxy": "socks5h://127.0.0.1:9150",
                "namingHint": "via exit",
                "laneTag": "server-safe",
                "totalBytes": 12,
            },
            {
                "itemId": "item-no-exit",
                "url": "http://127.0.0.1:1/b.mp4",
                "namingHint": "no exit",
                "laneTag": "server-safe",
                "totalBytes": 12,
            },
        ],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert r.status_code == 200
    assert r.json()["duplicate"] is False

    assert tmp_hub.db.get_item("item-via-exit")["proxy"] == "socks5h://127.0.0.1:9150"
    assert tmp_hub.db.get_item("item-no-exit")["proxy"] is None
