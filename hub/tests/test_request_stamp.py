"""RT-STAMP — the row keeps the request the hub actually sent.

items.headers has existed since v10 and is NULL in 0 of 1176 live rows: M-116
shipped a column and waited for a sender that never sent. So no row could say
which User-Agent or Referer fetched its bytes, and a retry could not be
replayed. `request` records what went out, and is never read back into a
request (SCHEMA_V17 names the reason).
"""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


class EchoOrigin(BaseHTTPRequestHandler):
    """Answers 200 and remembers the Referer it was offered, so a test can tell
    the refused request from the one that produced the bytes."""

    body = b""
    seen = []

    def do_GET(self):
        type(self).seen.append(dict(self.headers))
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.fixture
def stamp_origin():
    holder = {}

    def start(body, cls=EchoOrigin):
        class H(cls):
            seen = []

        H.body = body
        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        holder["server"] = server
        holder["cls"] = H
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{server.server_address[1]}/v.mp4", H

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _enqueue(tmp_hub, url, **fields):
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": "item-stamp", "url": url, "namingHint": "stamp-video",
            "laneTag": "server-safe", "priority": 50}
    item.update(fields)
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-stamp", "items": [item],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200


def test_v17_adds_the_column_and_the_allowlist_takes_it(tmp_hub, pair_token):
    """`request` is in the schema and in update_item's allowlist.

    The allowlist is the part that fails silently: everything not in it is
    dropped by a `continue` with no log, which is how `lane` (RT-LANEFACT) and
    `proxy` (RT-ROUTE) both lost their write-backs for whole schema versions.
    """
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    cols = {row[1] for row in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert "request" in cols
    tmp_hub.db.stamp_request("item-stamp", {"User-Agent": "Mozilla/5.0 test"})
    row = tmp_hub.db.get_item("item-stamp")
    assert row["request"] == {"User-Agent": "Mozilla/5.0 test"}


def test_stamp_drops_the_credential_headers_and_keeps_the_shape(tmp_hub, pair_token):
    """The jar has its own sealed column. A plaintext copy of the session in
    this one would put the credential where the seal does not reach, so the
    stamper drops Cookie/Authorization/X-API-Key once, for every caller."""
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    tmp_hub.db.stamp_request("item-stamp", {
        "User-Agent": "Mozilla/5.0", "Referer": "https://site.test/p",
        "Cookie": "sid=secret", "authorization": "Bearer t",
        "X-API-Key": "k", "Range": "bytes=0-", "Empty": ""})
    request = tmp_hub.db.get_item("item-stamp")["request"]
    assert request == {"Range": "bytes=0-", "Referer": "https://site.test/p",
                       "User-Agent": "Mozilla/5.0"}


def test_an_empty_stamp_writes_nothing(tmp_hub, pair_token):
    """No headers is not the same as an empty dict on the row: NULL stays
    'this lane never stamped', which is a claim about the lane, not the host."""
    _enqueue(tmp_hub, "http://127.0.0.1:9/v.mp4")
    tmp_hub.db.update_item("item-stamp", request=None)
    tmp_hub.db.stamp_request("item-stamp", {})
    assert tmp_hub.db.get_item("item-stamp")["request"] is None
    tmp_hub.db.stamp_request("item-stamp", {"Cookie": "only=credential"})
    assert tmp_hub.db.get_item("item-stamp")["request"] is None


class GoneOrigin(BaseHTTPRequestHandler):
    """A dead signed link: 410, no body. This is the shape of 41 of the 53 live
    lane2 rows since v17 (status expired, errorClass expired-url, bytesDone 0)
    and the shape that never reached the stamp."""

    seen = []

    def do_GET(self):
        type(self).seen.append(dict(self.headers))
        self.send_response(410)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass


def test_the_final_request_dict_is_the_one_that_was_sent():
    """RT-STAMPEARLY control: the helper is pure, so the two rules the lane
    depends on are pinned without a socket — a copy, and the heal's drop."""
    from hub.lanes.lane2_direct import _final_request_headers

    sent = {"User-Agent": "ua", "Referer": "https://page.test/1", "Range": "bytes=0-"}
    assert _final_request_headers(sent) == sent
    assert _final_request_headers(sent) is not sent, "a copy, never the caller's dict"
    assert _final_request_headers(sent, referer_dropped=True) == {
        "User-Agent": "ua", "Range": "bytes=0-"}
    popped = {"User-Agent": "ua", "Referer": "https://page.test/1"}
    assert _final_request_headers(popped) == popped
    assert _final_request_headers(None) == {}


def test_a_dead_link_records_the_request_it_was_offered(tmp_hub, pair_token,
                                                        stamp_origin):
    """RT-STAMPEARLY. The stamp sat below every early return in lane2, so a row
    that died before a body arrived recorded nothing at all."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    url, origin = stamp_origin(b"", cls=GoneOrigin)
    _enqueue(tmp_hub, url, referer="https://page.test/watch/9", cookies={"sid": "abc"})
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-stamp"))

    # CONTROL: this run really took the dead-link arm, so the assertion below
    # measures the early return and not a success that stamped on the way past.
    assert result.get("error") == "expired-url", result
    assert result.get("code") == "http-410", result

    request = tmp_hub.db.get_item("item-stamp")["request"]
    assert request is not None, "a dead link must still say what it was asked for"
    assert request.get("Referer") == "https://page.test/watch/9"
    assert "User-Agent" in request
    assert "Cookie" not in request, "the jar stays in its sealed column"
    # And the recorded dict is the one the origin was actually offered.
    assert origin.seen[-1].get("Referer") == "https://page.test/watch/9"


def test_a_lane2_run_records_the_request_that_fetched_the_bytes(
        tmp_hub, pair_token, stamp_origin):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    url, origin = stamp_origin(b"t" * 8192)
    _enqueue(tmp_hub, url, referer="https://page.test/watch/1",
             cookies={"sid": "abc"})
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane2.fetch_item(tmp_hub.db.get_item("item-stamp"))

    assert "error" not in result
    request = tmp_hub.db.get_item("item-stamp")["request"]
    assert request["Referer"] == "https://page.test/watch/1"
    assert "User-Agent" in request
    assert "Cookie" not in request
    # Control: the origin really was offered that Referer, so the stamp is a
    # record of a request that happened, not of a dict the lane built.
    assert origin.seen[-1].get("Referer") == "https://page.test/watch/1"
    assert origin.seen[-1].get("Cookie") == "sid=abc"


def test_the_stamp_never_becomes_an_input_again(tmp_hub, pair_token, stamp_origin,
                                                monkeypatch):
    """The falsifier for choosing a new column over reusing items.headers.

    _browser_headers() lets item-supplied headers WIN over the assembled ones,
    so writing the derived request into `headers` would make it an input on the
    next attempt: a Referer the host refused (REFERER_HOSTILE) would return from
    the dead column and undo the learned drop. A row that carries a stamped
    request must assemble exactly like a row that does not.
    """
    from urllib.parse import urlsplit

    from hub.lanes import lane2_direct

    url, _origin = stamp_origin(b"u" * 1024)
    # REFERER_HOSTILE is keyed on the netloc, port included — _referer_retry
    # adds urlsplit(url).netloc. A bare host would never match a loopback URL,
    # which is how this test first failed: the rule was working, the key was not.
    hostile = urlsplit(url).netloc
    item = {"itemId": "x", "url": url, "referer": "https://page.test/1",
            "request": {"Referer": "https://page.test/1",
                        "User-Agent": "stale/stamp"}}
    # Control first: with the host unknown the Referer does ride, so the
    # assertion below measures the hostile rule and not a broken assembly.
    assert lane2_direct._browser_headers(item, url).get("Referer") == "https://page.test/1"
    lane2_direct.REFERER_HOSTILE.add(hostile)
    try:
        headers = lane2_direct._browser_headers(item, url)
        assert "Referer" not in headers, "a hostile host must still lose the Referer"
        assert headers["User-Agent"] == lane2_direct.BROWSER_UA
    finally:
        lane2_direct.REFERER_HOSTILE.discard(hostile)
