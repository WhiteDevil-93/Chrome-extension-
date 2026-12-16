"""RT-OFFERED — the row names the exit the hub OFFERED, not only the one that served.

items.proxy is the SENDER's ask, and it is empty in 650 of 650 live rows (measured
2026-12-16 on a WAL snapshot): the senders on this machine never name an exit, so
the exit comes from config.json's socks_proxy through _proxies_for. items.route
names the hop that SERVED — 114 stamped rows say 50x socks5h://127.0.0.1:9055, 64x
'engine', 0x 'direct', 0x 'home' — but the offer itself was nowhere. The moment a
hop is skipped, route reads 'direct' and the URL of the exit it skipped is gone,
and a 'home' row cannot be told apart from "no exit was ever configured".

Control rule per lane: every arm asserts the row SHAPE it is claiming, and the NULL
meanings are asserted, not assumed — NULL route means no hop answered, NULL offer
means the stamp never reached the row.
"""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

REFUSED = "127.0.0.1:9"        # discard: nothing listens, connect is refused at once


class Origin(BaseHTTPRequestHandler):
    body = b""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.fixture
def offered_origin():
    """A one-shot origin; returns the start fn, like the route suite's fixture."""
    holder = {}

    def start(body):
        class H(Origin):
            pass

        H.body = body
        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        holder["server"] = server
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{server.server_address[1]}/v.mp4"

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _enqueue(tmp_hub, url, proxy=None, item_id="item-offered"):
    # The pool would race the direct lane call and the row assertions after it.
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": item_id, "url": url, "namingHint": "offered-video",
            "laneTag": "server-safe", "priority": 50}
    if proxy:
        item["proxy"] = proxy
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-offered", "items": [item],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200
    return item_id


def _lane2(tmp_hub):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    return Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)


def _clear_env(monkeypatch):
    monkeypatch.delenv("ABL_HUB_SOCKS_PROXY", raising=False)
    monkeypatch.delenv("ABL_HUB_HIDDEN_PULL", raising=False)
    monkeypatch.delenv("ABL_HUB_DIRECT_FALLBACK", raising=False)


def test_control_v20_lands_the_column_on_a_fresh_db(tmp_hub):
    version = tmp_hub.db.conn.execute(
        "SELECT MAX(version) FROM schema_version").fetchone()[0]
    assert version >= 20, version
    columns = {r[1] for r in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert "offeredProxy" in columns, sorted(columns)
    # The NULL meaning, stated: an item that never ran has no offer, and that is
    # not the same row as one that ran with no exit on the table.
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    assert tmp_hub.db.get_item("item-offered")["offeredProxy"] is None


def test_update_item_takes_the_new_column(tmp_hub):
    """The allowlist is the trap that ate `lane`, `proxy`, `pageUrl` and `url`.

    A field missing from update_item's set is dropped by its `continue`, so a
    stamp can be written on every pull and still read back NULL forever.
    """
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    tmp_hub.db.update_item("item-offered",
                           offeredProxy="socks5h://127.0.0.1:9150")
    assert tmp_hub.db.get_item("item-offered")["offeredProxy"] == \
        "socks5h://127.0.0.1:9150"


def test_a_home_pull_names_home_rather_than_leaving_a_blank(
        tmp_hub, pair_token, offered_origin, monkeypatch):
    """"No exit was ever offered" is a fact about the row, and it gets a word."""
    _clear_env(monkeypatch)
    url = offered_origin(b"h" * 4096)
    _enqueue(tmp_hub, url)

    result = _lane2(tmp_hub).fetch_item(tmp_hub.db.get_item("item-offered"))

    assert "error" not in result
    row = tmp_hub.db.get_item("item-offered")
    assert row["route"] == "home"
    assert row["offeredProxy"] == "home"
    # The sender's ask is a different column and stays untouched by this stamp.
    assert not row["proxy"]


def test_a_skipped_exit_still_names_the_exit_it_skipped(
        tmp_hub, pair_token, offered_origin, monkeypatch):
    """The row shape the gap hid, and the reason the column exists.

    Hidden pull on with an exit configured: a clearnet URL is offered the exit,
    the exit refuses the connection, the home line serves the bytes. Before V20
    that row read route='direct', proxy=NULL — which could not say WHICH exit was
    skipped, and read identically to a pull that never had an exit.

    Direct fallback is named explicitly because hidden pull turns it OFF by
    default (_attempts_for: allow_direct defaults to not hidden_pull), so without
    it the exit's refusal is simply proxy-down and no 'direct' row ever appears.
    """
    monkeypatch.setenv("ABL_HUB_DIRECT_FALLBACK", "1")
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "1")
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", REFUSED)
    url = offered_origin(b"s" * 4096)
    _enqueue(tmp_hub, url)

    result = _lane2(tmp_hub).fetch_item(tmp_hub.db.get_item("item-offered"))

    assert "error" not in result
    row = tmp_hub.db.get_item("item-offered")
    assert row["route"] == "direct"
    assert row["proxyBypassed"] == 1
    assert row["offeredProxy"] == f"socks5h://{REFUSED}"
    # The sender never asked for an exit, so its column stays empty: the offer
    # came from the hub's own configuration, which is the fact this column keeps.
    assert not row["proxy"]


def test_the_offer_survives_a_wire_that_never_answered(
        tmp_hub, pair_token, monkeypatch):
    """Stamp before the wire, so a dead exit still says what was on the table.

    An .onion name with a refused exit has no direct hop to fall back to, so no
    hop ever answers: route stays NULL (nothing served) while the offer is
    stamped. Two NULLs with two different meanings, on one row.
    """
    _clear_env(monkeypatch)
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", REFUSED)

    _enqueue(tmp_hub, "http://abcdef.onion/v.mp4", proxy=f"socks5h://{REFUSED}")

    result = _lane2(tmp_hub).fetch_item(tmp_hub.db.get_item("item-offered"))

    assert result.get("error")
    row = tmp_hub.db.get_item("item-offered")
    assert row["route"] is None
    assert row["offeredProxy"] == f"socks5h://{REFUSED}"


def test_the_engine_lane_names_its_offer_before_the_engine_exists(
        tmp_hub, pair_token, monkeypatch):
    """Widepipe stamps before anything touches the wire, so an engine-missing row
    still says how it would have been fetched — and its offer is the same value
    widepipe_env hands the child as WIDEPIPE_SOCKS_PROXY. Hidden pull is on here
    because that is what makes the hub offer an exit to a clearnet host at all:
    with it off, _proxies_for returns None for engine.test and the honest answer
    is 'home' (which the home arm above already pins)."""
    _clear_env(monkeypatch)
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "1")
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", REFUSED)
    from hub.jobs import JobManager
    from hub.lanes import Lane3Widepipe

    item_id = _enqueue(tmp_hub, "http://engine.test/v.mp4")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = Lane3Widepipe({}, tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane.fetch_item(tmp_hub.db.get_item(item_id))

    assert result.get("error") == "engine-missing"
    row = tmp_hub.db.get_item(item_id)
    assert row["route"] == "engine"
    assert row["offeredProxy"] == f"socks5h://{REFUSED}"
