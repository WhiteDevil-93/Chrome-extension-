"""RT-PROBE — one request from the hub's own exit, with no row created.

Every other hub read is item-bound (`replay` needs a row, `tail` reads the table)
and the only verb that touches a URL is `pull`, which creates a job, a row, a
file and a name. These arms pin that a probe answers, from the hub's exit, with
the lane's own machinery, and that a refusal to answer is a named answer rather
than a 500.
"""

import inspect
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from hub.lanes.lane2_direct import probe_url


BODY = b"q" * 4096


class _Origin(BaseHTTPRequestHandler):
    """200 + Content-Length + Content-Type, unless a flag says otherwise."""

    body = b""
    status = 200
    chunked = False
    redirect_to = None
    seen = None

    def do_GET(self):
        type(self).seen.append((self.path, self.headers.get("User-Agent")))
        if self.redirect_to and self.path == "/a":
            self.send_response(302)
            self.send_header("Location", self.redirect_to)
            self.end_headers()
            return
        self.send_response(self.status)
        self.send_header("Content-Type", "video/mp4")
        if self.chunked:
            self.send_header("Transfer-Encoding", "chunked")
        else:
            self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        if self.chunked:
            for i in range(0, len(self.body), 2048):
                part = self.body[i:i + 2048]
                self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
        else:
            self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def _free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port      # closed on purpose: nothing is listening here


@pytest.fixture
def origin():
    """Serve a handler class on an ephemeral port; return (base_url, class)."""
    servers = []

    def start(handler_cls, body=BODY, **flags):
        class Origin(handler_cls):
            pass

        Origin.body = body
        Origin.seen = []
        for name, value in flags.items():
            setattr(Origin, name, value)
        server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        servers.append(server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_address[1]
        return f"http://127.0.0.1:{port}", Origin

    yield start

    for server in servers:
        server.shutdown()


def test_control_a_live_origin_answers_with_its_own_declared_size(tmp_hub, pair_token, origin):
    """CONTROL. The simplest possible claim, and every arm below is a variation
    of it: the hub asks, the origin answers, the answer is the origin's."""
    base, Origin = origin(_Origin)
    response = tmp_hub.client.get(f"/api/probe?url={base}/x.mp4")
    assert response.status_code == 200, response.text
    answer = response.json()
    assert "error" not in answer, answer
    assert answer["status"] == 200, answer
    assert answer["bytesTotal"] == len(BODY)
    assert answer["contentType"] == "video/mp4"
    assert answer["finalUrl"].endswith("/x.mp4")
    assert isinstance(answer["ms"], int) and answer["ms"] >= 0
    # No proxy configured in the test hub, so the honest hop word is the hub's
    # own home-line word — the same vocabulary `offeredProxy` and the Wire panel
    # use, not a fourth one invented here.
    assert answer["hop"] == "home", answer
    assert answer["proxied"] is False
    assert Origin.seen[0][0] == "/x.mp4"
    assert "Mozilla" in Origin.seen[0][1]      # dressed as the browser, not as urllib


def test_the_probe_creates_no_row_and_no_job(tmp_hub, pair_token, origin):
    """`pull` puts work in the library; a probe is a question. The count is read
    before and after, so this cannot pass because nothing was ever enqueued."""
    base, _ = origin(_Origin)
    before = len(tmp_hub.db.list_active_items())
    tmp_hub.client.post("/enqueue", json={
        "jobId": "job-probe", "items": [{"itemId": "item-probe", "url": "https://x.test/a.mp4",
                                         "namingHint": "probe-demo", "laneTag": "server-safe"}],
        "downloadRoot": "Downloads", "source": "extension"})
    tmp_hub.app.state.worker_stop.set()
    active = len(tmp_hub.db.list_active_items())
    assert active == before + 1
    response = tmp_hub.client.get(f"/api/probe?url={base}/x.mp4")
    assert response.status_code == 200
    assert len(tmp_hub.db.list_active_items()) == active


def test_an_origin_that_declares_nothing_leaves_the_size_none(tmp_hub, pair_token, origin):
    """The corpus's own shape: a chunked origin with no Content-Length. `null`,
    not 0, so the CLI can say "size not declared" instead of "0 B"."""
    base, _ = origin(_Origin, chunked=True)
    answer = tmp_hub.client.get(f"/api/probe?url={base}/x.mp4").json()
    assert answer["status"] == 200
    assert answer["bytesTotal"] is None, answer


def test_a_404_is_an_answer_not_a_failure(tmp_hub, pair_token, origin):
    base, _ = origin(_Origin, status=404, body=b"gone")
    response = tmp_hub.client.get(f"/api/probe?url={base}/dead.mp4")
    assert response.status_code == 200          # the ask succeeded
    answer = response.json()
    assert "error" not in answer, answer
    assert answer["status"] == 404, answer


def test_a_redirect_is_followed_the_way_a_pull_would_follow_it(tmp_hub, pair_token, origin):
    """`_confined_get` follows by hand so the jar and Referer ride only while the
    origin holds. A probe that used plain requests would answer for a different
    request than the hub actually makes."""
    base, Origin = origin(_Origin, redirect_to="/b.mp4")
    answer = tmp_hub.client.get(f"/api/probe?url={base}/a").json()
    assert answer["status"] == 200
    assert answer["finalUrl"].endswith("/b.mp4"), answer
    assert [path for path, _agent in Origin.seen] == ["/a", "/b.mp4"], Origin.seen


def test_a_dead_port_is_a_named_answer(tmp_hub, pair_token):
    """Nothing is listening on that port, and the operator still gets a sentence
    with a hop and a timing in it. 45 of the corpus's rows are http-410 dead
    links: "gone" and "no route to it" are different answers."""
    answer = probe_url(f"http://127.0.0.1:{_free_port()}/x.mp4", timeout=3)
    assert answer["error"] == "probe-failed", answer
    assert answer["code"], answer
    assert answer["hop"] == "home"
    assert isinstance(answer["ms"], int)
    assert "status" not in answer, answer       # never answered, so never invented


def test_a_bad_ask_is_refused_before_the_wire(tmp_hub, pair_token):
    missing = tmp_hub.client.get("/api/probe")
    assert missing.status_code == 400
    assert missing.json()["code"] == "url-required", missing.json()
    scheme = tmp_hub.client.get("/api/probe?url=ftp://host/x")
    assert scheme.status_code == 400
    assert scheme.json()["code"] == "url-unsupported", scheme.json()
    junk = tmp_hub.client.get("/api/probe?url=http://host/x&timeoutSec=soon")
    assert junk.status_code == 400
    assert "timeoutSec" in junk.json()["code"], junk.json()
    wide = tmp_hub.client.get("/api/probe?url=http://host/x&timeoutSec=900")
    assert wide.status_code == 400
    assert "1-120" in wide.json()["code"], wide.json()


def test_the_probe_endpoint_is_authenticated_like_every_other_read(tmp_hub):
    """No token: 403 bad-token, not a fetch. A probe that skipped the gate would
    be an unauthenticated outbound request from a private hub."""
    response = tmp_hub.client.get("/api/probe?url=http://host/x",
                                  headers={"authorization": "Bearer nope"})
    assert response.status_code == 403, response.status_code
    assert response.json()["code"] == "bad-token", response.json()


def test_the_probe_handler_is_sync_so_it_cannot_stall_the_event_loop(tmp_hub):
    """It holds a socket for up to timeoutSec. Under FastAPI an `async def`
    handler runs on the event loop, so a 20-second probe would sit on the one
    thread the browser's chunk POSTs need - the only way a read-only verb can
    cost a download. A sync def goes to the threadpool."""
    routes = {getattr(route, "path", None): route for route in tmp_hub.app.routes}
    route = routes.get("/api/probe")
    assert route is not None, sorted(routes)
    assert not inspect.iscoroutinefunction(route.endpoint), route.endpoint


def test_the_verb_prints_one_line_and_exits_zero_for_an_origin_404(monkeypatch):
    from hub import cli

    calls = []

    def fake_get(base, token, query):
        calls.append(query)
        return 200, {"status": 404, "contentType": "text/html", "bytesTotal": None,
                     "hop": "socks5h://127.0.0.1:9055", "ms": 842,
                     "finalUrl": "http://host/x", "url": "http://host/x"}

    monkeypatch.setattr(cli, "get", fake_get)
    lines = []
    assert cli.verb_probe("http://h", "t", lines.append, "http://host/x", timeout=30) == cli.EXIT_OK
    assert "probe" in lines[0]
    assert "size not declared" in lines[0]
    assert "tor:9055" in lines[0]          # one vocabulary, the CLI's own hop word
    assert "842 ms" in lines[0]
    assert "timeoutSec=30" in calls[0]


def test_the_verb_names_a_stale_hub_instead_of_printing_nothing(monkeypatch):
    """The migration window: the running hub answers 405 for a route it never
    heard of, and silence would read as "that URL is dead"."""
    from hub import cli

    monkeypatch.setattr(cli, "get", lambda base, token, query: (405, {"error": "bad-request"}))
    lines = []
    assert cli.verb_probe("http://h", "t", lines.append, "http://host/x") == cli.EXIT_NO_HUB
    assert "restart" in lines[0], lines


def test_the_verb_reports_a_wire_answer_that_was_no_answer(monkeypatch):
    from hub import cli

    monkeypatch.setattr(cli, "get", lambda base, token, query: (
        200, {"error": "probe-failed", "code": "ConnectionError", "hop": "home", "ms": 12}))
    lines = []
    assert cli.verb_probe("http://h", "t", lines.append, "http://host/x") == cli.EXIT_OK
    assert "ConnectionError" in lines[0], lines
    assert "via home" in lines[0], lines
