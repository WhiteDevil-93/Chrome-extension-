"""RT-PRESENT: the presentation dispense.

A scraper stores page URLs; the hub cannot open them (the signed play URL is
JS-born), so a browser must be handed a bounded batch. These tests pin the three
things the operator's design depends on: the batch is bounded and moves forward,
.onion names route to the Tor browser, and the queued tally counts URLs that are
still waiting to be presented."""

from hub.db import HubDB


def _mk_item(db, item_id, url, status="queued", created="2026-12-14T00:00:00Z", job_id="job-present"):
    db.create_item({
        "itemId": item_id,
        "jobId": job_id,
        "url": url,
        "lane": "server-safe",
        "status": status,
        "created_at": created,
        "updated_at": created,
    })


def _seed(db):
    db.create_job({"jobId": "job-present", "created_at": "2026-12-14T00:00:00Z",
                   "updated_at": "2026-12-14T00:00:00Z", "lane": "server-safe"})
    _mk_item(db, "i1", "https://justthegays.tv/p1", created="2026-12-14T00:00:01Z")
    _mk_item(db, "i2", "https://justthegays.tv/p2", created="2026-12-14T00:00:02Z")
    _mk_item(db, "i3", "https://justthegays.tv/p3", created="2026-12-14T00:00:03Z")
    _mk_item(db, "i4", "http://knabenxyzjl3bt5a.onion/p4", created="2026-12-14T00:00:04Z")
    _mk_item(db, "i5", "https://justthegays.tv/p5", status="downloading",
             created="2026-12-14T00:00:05Z")


def test_fresh_db_carries_presented_at(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    names = [d[0] for d in db.conn.execute("SELECT * FROM items").description]
    assert "presentedAt" in names
    versions = [r[0] for r in db.conn.execute("SELECT version FROM schema_version").fetchall()]
    assert 14 in versions


def test_unpresented_counts_only_queued_and_unhanded(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    _seed(db)
    assert db.count_unpresented() == 4            # i5 is downloading, not waiting
    picked = db.list_unpresented(limit=3)
    assert [it["itemId"] for it in picked] == ["i1", "i2", "i3"]   # FIFO, bounded
    assert db.mark_presented([it["itemId"] for it in picked]) == 3
    assert db.count_unpresented() == 1
    # marking twice cannot un-present or double-count
    assert db.mark_presented(["i1"]) == 0
    # a hand-off never touches a row that is not queued
    assert db.mark_presented(["i5"]) == 0
    assert db.get_item("i5")["presentedAt"] is None


def test_browser_routing_splits_onion_from_clearnet(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    _seed(db)
    tor = db.list_unpresented(limit=8, browser="tor")
    chrome = db.list_unpresented(limit=8, browser="chrome")
    assert [it["itemId"] for it in tor] == ["i4"]
    assert [it["itemId"] for it in chrome] == ["i1", "i2", "i3"]
    assert db.count_unpresented(browser="chrome") == 3
    assert db.count_unpresented(browser="tor") == 1
    # an unknown browser name is no filter at all, not an empty batch
    assert db.count_unpresented(browser="brave") == 4


def test_next_endpoint_dispenses_forward(tmp_hub, pair_token):
    """The batch must move: handing the same three URLs back forever is the bug
    this whole column exists to stop."""
    db = tmp_hub.db
    db.create_job({"jobId": "job-next", "created_at": "2026-12-14T00:00:00Z",
                   "updated_at": "2026-12-14T00:00:00Z", "lane": "server-safe"})
    for n in range(1, 6):
        _mk_item(db, f"n{n}", f"https://justthegays.tv/p{n}",
                 created=f"2026-12-14T00:00:0{n}Z", job_id="job-next")

    auth = {"authorization": f"Bearer {pair_token}"}
    first = tmp_hub.client.post("/next", json={"limit": 3}, headers=auth)
    assert first.status_code == 200
    body = first.json()
    assert body["type"] == "NEXT_ACK"
    assert [it["itemId"] for it in body["items"]] == ["n1", "n2", "n3"]
    assert body["waiting"] == 2
    assert all(it["presentedAt"] for it in body["items"])
    assert db.get_item("n1")["presentedAt"]

    second = tmp_hub.client.post("/next", json={"limit": 3}, headers=auth)
    got = [it["itemId"] for it in second.json()["items"]]
    assert got == ["n4", "n5"]                     # forward, not the same three
    assert second.json()["waiting"] == 0

    third = tmp_hub.client.post("/next", json={"limit": 3}, headers=auth)
    assert third.json()["items"] == []
    assert third.json()["waiting"] == 0


def test_next_refuses_a_silly_batch_size(tmp_hub, pair_token):
    """limit is bounded by the schema, and the refusal is a 400 naming the route,
    not a 500 from the database."""
    auth = {"authorization": f"Bearer {pair_token}"}
    for bad in (0, 99, -3):
        r = tmp_hub.client.post("/next", json={"limit": bad}, headers=auth)
        assert r.status_code == 400, bad
        assert r.json().get("code") == "next-invalid"


def test_next_requires_the_token(tmp_hub):
    r = tmp_hub.client.post("/next", json={"limit": 3},
                            headers={"authorization": "Bearer not-the-token"})
    assert r.status_code in (401, 403)
