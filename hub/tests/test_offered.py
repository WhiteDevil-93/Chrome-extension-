"""RT-OFFERED — the row names the exit the hub OFFERED, not only the one that served.

items.proxy was the SENDER's ask and it was empty in 650 of 650 live rows (measured
2026-12-16 on a WAL snapshot): the senders on this machine never name an exit, so
the exit comes from config.json's socks_proxy through _proxies_for. RT-PROXYCOL
(dc584d2) then moved that decision to enqueue — `JobManager._effective_proxy` writes
the same exit into items.proxy before the first write, because `item_subdir()` reads
that column to place the .part — so the column is now "the exit this row was told to
ride", bare host:port, and only rows older than dc584d2 still read NULL for a hub
with an exit configured. This suite pins BOTH columns' meanings side by side. items.route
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
    # Nothing on the table and nothing configured (_clear_env), so the enqueue
    # decision RT-PROXYCOL writes into items.proxy is None as well: on a hub with
    # no exit, both columns agree that no exit exists.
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
    # RT-PROXYWORD: the sender never asked for an exit, but dc584d2 decides the
    # exit at enqueue and stores it, so items.proxy now names the SAME exit in
    # bare host:port form while offeredProxy names it in route's vocabulary. The
    # offer is not gone from the row when the hop is skipped — it is in both.
    assert row["proxy"] == REFUSED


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

def test_enqueue_names_the_exit_before_any_lane_runs(
        tmp_hub, monkeypatch):
    """RT-PROXYWORD: the offer can be older than the lane.

    Since dc584d2 the exit is decided at enqueue, because placement reads
    items.proxy to choose between the root and root/Tor and must ask before the
    first write. So a row that never reaches the wire already names its exit —
    which is the one row shape where items.proxy is populated and offeredProxy is
    legitimately NULL. An .onion name is offered the exit whether hidden_pull is
    on or off, which keeps this arm about the ORDER of the two stamps and not
    about the hub's posture.
    """
    _clear_env(monkeypatch)
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", REFUSED)

    _enqueue(tmp_hub, "http://abcdef.onion/v.mp4")

    row = tmp_hub.db.get_item("item-offered")
    assert row["proxy"] == REFUSED              # decided at enqueue
    assert row["offeredProxy"] is None          # no lane reached the wire
    assert row["route"] is None                 # nothing served
    # ...and the placement that motivated the stamp follows from the same column.
    # The leaf is what matters, not the file name: finalName comes from the
    # namingHint, so this asserts the Tor leaf and nothing else.
    assert "/Tor/" in row["partPath"].replace("\\", "/"), row["partPath"]


# ------------------------------------------------------- the read side (RT-OFFEREDREAD)


def _home_pull(tmp_hub, offered_origin, monkeypatch):
    """One clearnet pull with no exit on the table, so both columns have a word."""
    _clear_env(monkeypatch)
    url = offered_origin(b"r" * 4096)
    item_id = _enqueue(tmp_hub, url)
    result = _lane2(tmp_hub).fetch_item(tmp_hub.db.get_item(item_id))
    assert "error" not in result
    return item_id


def test_the_summary_counts_what_was_offered(tmp_hub, pair_token, offered_origin, monkeypatch):
    """The roll-up beside `routes`, with its own silence group.

    Control first: the row itself carries both words, then the aggregate is
    asked. `(unoffered)` must count the rows V20 never reached — here, zero —
    and must not be confused with `home`.
    """
    item_id = _home_pull(tmp_hub, offered_origin, monkeypatch)
    row = tmp_hub.db.get_item(item_id)
    assert (row["route"], row["offeredProxy"]) == ("home", "home")

    summary = tmp_hub.db.queue_summary()
    assert summary["routes"].get("home", 0) >= 1
    assert summary["offered"].get("home", 0) >= 1
    assert summary["offered"].get("(unoffered)", 0) == 0


def test_hub_routes_prints_the_offer_tally(tmp_hub, pair_token, offered_origin, monkeypatch):
    """End to end from a bare shell: the verb reaches the same two words."""
    from hub import cli

    _home_pull(tmp_hub, offered_origin, monkeypatch)
    out = []
    code = cli.run(["routes"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    offers = [line for line in out if line.startswith("offers")]
    assert len(offers) == 1, out
    assert "home 1" in offers[0], offers[0]


def test_an_offered_exit_is_named_by_port(tmp_hub, pair_token, monkeypatch):
    """Two exits on one machine are only distinguishable by port, so that is
    what survives the rendering — same rule `_hop_word` already applies to
    `routes`."""
    from hub import cli

    canned = {
        "/health": (200, {"status": "ok", "version": "0", "port": 1, "uptime": 1}),
        "/api/summary": (200, {
            "routes": {"socks5h://127.0.0.1:9055": 2, "(unstamped)": 5},
            "offered": {"socks5h://127.0.0.1:9055": 2, "(unoffered)": 5},
            "total": 7}),
    }
    monkeypatch.setattr(cli, "get", lambda base, token, path: canned.get(path, (0, {})))
    out = []
    assert cli.verb_routes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    offers = [line for line in out if line.startswith("offers")]
    assert len(offers) == 1, out
    assert "tor:9055 2" in offers[0], offers[0]
    assert "5 unoffered" in offers[0], offers[0]


def test_a_hub_that_never_computed_the_offer_says_nothing_about_it(
        tmp_hub, pair_token, monkeypatch):
    """The migration window, honoured: an older /api/summary has no `offered`
    key, and the honest answer is an absent line, not `offers none named`."""
    from hub import cli

    canned = {
        "/health": (200, {"status": "ok", "version": "0", "port": 1, "uptime": 1}),
        "/api/summary": (200, {"routes": {"home": 3}, "total": 3}),
    }
    monkeypatch.setattr(cli, "get", lambda base, token, path: canned.get(path, (0, {})))
    out = []
    assert cli.verb_routes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    assert not any("offers" in line for line in out), out
    assert any(line.startswith("routes") for line in out), out
