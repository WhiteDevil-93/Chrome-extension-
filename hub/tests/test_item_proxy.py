"""Per-item Tor-exit carrier: schema v1 -> v2 migration, the items row
persisting the proxy, and the row value reaching lane 2's requests dict."""

import sqlite3

from hub.db import SCHEMA_V1, HubDB
from hub.lanes.lane2_direct import _attempts_for, _proxies_for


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


def test_env_fallback_is_onion_only(monkeypatch):
    """The hub-wide exit exists for .onion names. A clearnet URL that rode it
    died two ways: exit-node blocks, and IP-bound stream URLs (Aylo's CDN
    hash covers ip= — a Tor exit earned a 404, verified 2026-12-06)."""
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", "127.0.0.1:9123")
    # an onion name rides the hub-wide exit (socks5h resolves through the proxy)
    assert _proxies_for({"url": "http://abc.onion/a.mp4"}) == {
        "http": "socks5h://127.0.0.1:9123",
        "https": "socks5h://127.0.0.1:9123",
    }
    # clearnet does not, even with the exit configured
    assert _proxies_for({"url": "https://example.invalid/a.mp4"}) is None
    # the item's own exit wins over everything, for any URL
    assert _proxies_for({
        "proxy": "socks5h://127.0.0.1:9150",
        "url": "https://example.invalid/a.mp4",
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


def test_referer_rides_the_wire_and_survives_the_row(tmp_path):
    """ItemInput.referer was accepted and sent but never persisted, so the
    worker's header builder always sent none — and Referer-gated CDNs
    (ev.phncdn.com) 404'd every hub fetch. v7 gives it a column."""
    from hub.db import HubDB

    db = HubDB(tmp_path / "hub.db")
    now = "2026-12-06T00:00:00Z"
    db.create_job({
        "jobId": "job-ref",
        "created_at": now,
        "updated_at": now,
        "lane": "server-safe",
    })
    assert db.create_item({
        "itemId": "item-ref",
        "jobId": "job-ref",
        "url": "https://ev.phncdn.com/x/240P.mp4?hash=abc",
        "lane": "server-safe",
        "status": "queued",
        "referer": "https://www.pornhub.com/view_video.php?viewkey=x",
        "created_at": now,
        "updated_at": now,
    })
    row = db.get_item("item-ref")
    assert row["referer"] == "https://www.pornhub.com/view_video.php?viewkey=x"

    # the header builder turns the persisted value into the header
    from hub.lanes.lane2_direct import _browser_headers
    headers = _browser_headers(row)
    assert headers.get("Referer") == "https://www.pornhub.com/view_video.php?viewkey=x"


def test_hidden_pull_puts_clearnet_on_the_exit(monkeypatch):
    """RT-HIDDEN-PULL: with the flag on, a clearnet item rides the hub-wide exit
    instead of leaving through the home line. The 6.17 GB already in the library
    all went direct (699/699 items had proxy NULL, proxyBypassed never set)."""
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", "127.0.0.1:9055")
    monkeypatch.delenv("ABL_HUB_HIDDEN_PULL", raising=False)
    assert _proxies_for({"url": "https://cdn.gff.network/p/x"}) is None
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "1")
    assert _proxies_for({"url": "https://cdn.gff.network/p/x"}) == {
        "http": "socks5h://127.0.0.1:9055",
        "https": "socks5h://127.0.0.1:9055",
    }
    # onion behaviour is untouched by the flag
    assert _proxies_for({"url": "http://abc.onion/a.mp4"})["http"] == "socks5h://127.0.0.1:9055"
    # and an explicit per-item exit still outranks the hub-wide one
    assert _proxies_for({
        "proxy": "socks5h://127.0.0.1:9150",
        "url": "https://cdn.gff.network/p/x",
    })["http"] == "socks5h://127.0.0.1:9150"


def test_hidden_pull_without_a_socks_config_stays_honest(monkeypatch):
    """Flag on but no exit configured is a misconfiguration, not a hidden pull."""
    monkeypatch.delenv("ABL_HUB_SOCKS_PROXY", raising=False)
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "true")
    assert _proxies_for({"url": "https://cdn.gff.network/p/x"}) is None


def test_attempts_fail_closed_when_the_pull_is_hidden(monkeypatch):
    """The direct retry used to be unconditional; under hidden pull it is a leak,
    so it must default off and come back only when named. Onion never gets it."""
    monkeypatch.delenv("ABL_HUB_DIRECT_FALLBACK", raising=False)
    proxies = {"http": "socks5h://127.0.0.1:9055", "https": "socks5h://127.0.0.1:9055"}
    # hidden pull off (deployed behaviour today): exit, then home line
    monkeypatch.delenv("ABL_HUB_HIDDEN_PULL", raising=False)
    assert _attempts_for(proxies, "https://cdn.gff.network/p/x") == [(proxies, False), (None, True)]
    # hidden pull on: one hop only — the item fails visibly instead of leaking
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "1")
    assert _attempts_for(proxies, "https://cdn.gff.network/p/x") == [(proxies, False)]
    # named by the operator, the leak returns on purpose
    monkeypatch.setenv("ABL_HUB_DIRECT_FALLBACK", "1")
    assert len(_attempts_for(proxies, "https://cdn.gff.network/p/x")) == 2
    monkeypatch.setenv("ABL_HUB_DIRECT_FALLBACK", "0")
    assert _attempts_for(proxies, "https://cdn.gff.network/p/x") == [(proxies, False)]
    # no proxies at all -> no direct "fallback" to record, and onion is never direct
    assert _attempts_for(None, "https://cdn.gff.network/p/x") == [(None, False)]
    assert _attempts_for(proxies, "http://abc.onion/a.mp4") == [(proxies, False)]
