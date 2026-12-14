"""RT-ROUTE — the row names the hop its bytes actually came through.

items.proxy is the request (what the sender asked for) and items.proxyBypassed
only says the exit was skipped. Neither answers the one question the hidden-pull
rule exists to make auditable: did this file leave the house through the home
line? Measured on the live hub 2026-12-14: 4 rows in 1035 carried a proxy at
all, and none of the 939 server-safe pulls could be answered.
"""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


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
def route_origin():
    """A one-shot origin; returns the start fn, like the lane-2 fixture."""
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


def _enqueue(tmp_hub, url, proxy=None):
    # Same reason as the lane-2 suite: the pool would race the direct lane call
    # and the row assertions that follow it.
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": "item-route", "url": url, "namingHint": "route-video",
            "laneTag": "server-safe", "priority": 50}
    if proxy:
        item["proxy"] = proxy
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-route", "items": [item],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200


def test_v16_adds_the_route_column_and_the_allowlist_takes_it(tmp_hub, pair_token):
    """V16 exists and update_item cannot silently drop the stamp again.

    The allowlist is the trap, not the ALTER: `lane` was missing from the same
    set and every write-back of the lane that ran was discarded by the
    `continue` for the last several schema versions (RT-LANEFACT).
    """
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    cols = {r[1] for r in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert "route" in cols
    tmp_hub.db.update_item("item-route", route="socks5h://127.0.0.1:9150",
                           proxy="socks5h://127.0.0.1:9050")
    row = tmp_hub.db.get_item("item-route")
    assert row["route"] == "socks5h://127.0.0.1:9150"
    assert row["proxy"] == "socks5h://127.0.0.1:9050"


def test_route_name_names_three_hops_and_no_fourth():
    from hub.lanes.lane2_direct import _route_name

    assert _route_name({"https": "socks5h://127.0.0.1:9150"}, False) == \
        "socks5h://127.0.0.1:9150"
    # The exit was offered and this hop skipped it — not the same fact as "there
    # was never an exit", which is what 'home' means.
    assert _route_name(None, True) == "direct"
    assert _route_name(None, False) == "home"
    # A proxy dict with neither key still names a hop; it does not lie as 'home'.
    assert _route_name({"socks": "127.0.0.1:9050"}, False) == "proxy"


def test_a_clearnet_pull_with_no_exit_records_home(tmp_hub, pair_token, route_origin):
    """No proxy offered is not the same row-shape as a bypassed one, and it is
    not NULL either: NULL is reserved for rows the stamp never reached."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    url = route_origin(b"r" * 4096)
    _enqueue(tmp_hub, url)
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-route"))

    assert "error" not in result
    row = tmp_hub.db.get_item("item-route")
    assert row["route"] == "home"
    assert not row["proxyBypassed"]


def test_a_dead_exit_records_direct_and_keeps_the_bypass_flag(
        tmp_hub, pair_token, route_origin):
    """The row must be readable on its own: which hop served it AND that the
    exit was skipped, without joining the two facts back together."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    url = route_origin(b"s" * 4096)
    # Port 9 (discard): nothing listens, so the SOCKS connect is refused at once.
    _enqueue(tmp_hub, url, proxy="socks5h://127.0.0.1:9")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-route"))

    assert "error" not in result
    row = tmp_hub.db.get_item("item-route")
    assert row["route"] == "direct"
    assert row["proxyBypassed"] == 1
    # The request survives the stamp: 'direct' is what ran, the proxy is what
    # was asked for, and losing the second would make the bypass unanswerable.
    assert row["proxy"] == "socks5h://127.0.0.1:9"


def test_item_route_reads_the_stamp_with_one_statement(tmp_hub, pair_token):
    """The worker's finally path calls this for every item, so it must answer
    without the full row and must never invent a hop for a row that has none."""
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    assert tmp_hub.db.item_route("no-such-item") is None
    tmp_hub.db.update_item("item-route", route="socks5h://127.0.0.1:9150")
    assert tmp_hub.db.item_route("item-route") == "socks5h://127.0.0.1:9150"
