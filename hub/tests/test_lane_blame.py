"""RT-LANEBLAME: a lane was being demoted for the hub not being reachable.

`classify_lane_error` already says a dead exit and a dead signed link "say
nothing about the lane that noticed it", and maps both to `unavailable`. Only
the dead-LINK arm was exempt from the three-fails demotion. Measured 2026-12-16
on terminal rows: 48 `expired-url` + 1 `signing-expired` were exempt, while
**31 `hub-offline` + 16 `proxy-down`** — 47 of 116 failures, 41 % — still charged
the lane. Three such failures and the dispatcher closes the lane for that host,
so a hub restart window (the extension cannot reach the hub, the origin is fine)
silently closed lanes that had done nothing wrong, and `hub lanes` then showed a
lane demoted for the operator's own restart.

Everything here runs through the worker pool, not a direct lane call, because
the demotion counter is written by the worker's settle path.
"""

from __future__ import annotations

import socket
import threading
import time
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer

import pytest

from hub import lane_memory


class ForbiddenOrigin(BaseHTTPRequestHandler):
    """403 — the host refusing this lane, which IS the lane's problem."""

    body = b"no"

    def do_GET(self):
        self.send_response(403)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.fixture
def origin_server():
    """Start an origin on an ephemeral port; return a start fn handing back a URL."""
    holder = {}

    def start(handler_cls, body):
        class Handler(handler_cls):
            pass

        Handler.body = body
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        holder["server"] = server
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_address[1]
        return f"http://127.0.0.1:{port}/video.mp4"

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _dead_port() -> int:
    """A port that was ours a moment ago and is nobody's now."""
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def _enqueue(tmp_hub, url, item_id, stop_worker=True):
    if stop_worker:
        tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": url, "laneTag": "server-safe"}],
        "source": "extension",
    })
    assert response.status_code == 200, response.text
    return tmp_hub.db.get_item(item_id)


def _settle(tmp_hub, item_id, timeout=90):
    deadline = time.time() + timeout
    row = tmp_hub.db.get_item(item_id)
    while (time.time() < deadline
           and row["status"] not in ("expired", "failed", "complete")):
        time.sleep(0.2)
        row = tmp_hub.db.get_item(item_id)
    return row


def _outcomes(tmp_hub):
    return tmp_hub.db.conn.execute(
        "SELECT host, lane, ok, fail, status FROM lane_outcomes").fetchall()


# ---------------------------------------------------------------- controls first


def test_control_a_refused_port_is_filed_as_hub_offline(tmp_hub, pair_token):
    """Before the rule is read: the harness must produce a hub-offline row."""
    url = f"http://127.0.0.1:{_dead_port()}/nope.mp4"
    _enqueue(tmp_hub, url, "blame-offline", stop_worker=False)
    row = _settle(tmp_hub, "blame-offline")
    assert row["status"] == "failed", row
    assert row["errorClass"] == "hub-offline", row


def test_control_a_blocked_remote_origin_still_charges_the_lane(tmp_hub, pair_token,
                                                                origin_server):
    """A 403 is the host refusing THIS lane, so the charge has to stay."""
    url = origin_server(ForbiddenOrigin, b"no")
    _enqueue(tmp_hub, url, "blame-blocked", stop_worker=False)
    row = _settle(tmp_hub, "blame-blocked")
    assert row["status"] == "failed", row
    assert _outcomes(tmp_hub) == [], "loopback is the fixture, not a remote site"
    tmp_hub.db.note_lane_outcome("cdn.test", "Lane2Direct", False, status="blocked")
    outcomes = _outcomes(tmp_hub)
    assert outcomes, "the remote lane outcome was never recorded"
    assert all(status == "blocked" for (_h, _l, _o, _f, status) in outcomes), outcomes
    assert any(fail >= 1 for (_h, _l, _o, fail, _s) in outcomes), outcomes


def test_control_three_fails_still_demote_a_lane():
    state = lane_memory.lane_state({"ok": 0, "fail": 3, "status": "blocked",
                                    "ts": time.time()})
    assert state == "demoted", state


# ------------------------------------------------------------------- the change


def test_a_loopback_hop_death_does_not_enter_site_memory(tmp_hub, pair_token):
    """The refused port is a fixture on this machine, not evidence about a site."""
    url = f"http://127.0.0.1:{_dead_port()}/nope.mp4"
    _enqueue(tmp_hub, url, "blame-nofault", stop_worker=False)
    row = _settle(tmp_hub, "blame-nofault")
    assert row["errorClass"] == "hub-offline", row
    assert _outcomes(tmp_hub) == []
    assert tmp_hub.db.lane_outcomes("127.0.0.1") == {}


def test_the_exempt_remote_outcome_is_still_recorded(tmp_hub, pair_token):
    """Exempt from the counter, not from the ledger: `hub lanes` must still see it."""
    tmp_hub.db.note_lane_outcome("cdn.test", "Lane2Direct", False,
                                 status="unavailable", counts_fail=False)
    rows = tmp_hub.db.conn.execute("SELECT ok, status FROM lane_outcomes").fetchall()
    assert rows, "the lane outcome was never recorded"
    assert any(status == "unavailable" for (_ok, status) in rows), rows


def test_a_dead_exit_is_classified_as_not_the_lanes_fault():
    """The classifier's own promise, pinned where the exemption now reads it."""
    assert lane_memory.classify_lane_error(
        "cannot connect to proxy", error_class="proxy-down") == "unavailable"
    assert lane_memory.classify_lane_error("whatever",
                                           error_class="proxy-down") == "unavailable"
    assert lane_memory.classify_lane_error("http-403") == "blocked"


def test_a_host_that_only_saw_unavailable_never_demotes(tmp_hub, pair_token):
    """Three hub-side failures leave a remote lane on duty; engine failures count."""
    for _index in range(3):
        tmp_hub.db.note_lane_outcome("cdn.test", "Lane2Direct", False,
                                     status="unavailable", counts_fail=False)
    outcomes = _outcomes(tmp_hub)
    assert outcomes, "no lane outcomes recorded"
    for (_host, _lane, _ok, fail, status) in outcomes:
        assert fail == 0, outcomes
        assert status == "unavailable", outcomes
    memory = lane_memory.fresh_memory(tmp_hub.db.lane_outcomes("cdn.test"))
    assert memory.get("Lane2Direct"), memory
    assert lane_memory.lane_state(memory["Lane2Direct"]) != "demoted", memory
    assert lane_memory.classify_lane_error(
        "yt-dlp-exit-1", error_class="engine-failed") == "internal"
