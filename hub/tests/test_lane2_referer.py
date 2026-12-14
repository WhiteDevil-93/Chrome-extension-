"""Lane-2 hotlink protection: a foreign Referer is not a dead URL.

Measured on the live CDN (media.redgifs.com, 2026-12-14, three clips): no
Referer -> 200, the host's own Referer -> 200, the discovering page's Referer
(https://gooned.app/u/EvaBragg) -> 403. The hub forwards the page's Referer
verbatim, so those rows died as `hub-offline/http-403` while a bare GET of the
same URL returned 200. The fix is one retry with the Referer dropped, then the
host is remembered for the rest of the process.

These tests drive the lane against a real local origin that reads Referer the
way that CDN does — no mocked HTTP.
"""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

# Every request the lane made, in order. The fixture wraps the handler in a
# subclass, so a class attribute would land on the wrapper and be invisible to
# the test — a module-level list cannot miss.
SEEN = []


@pytest.fixture(autouse=True)
def _clean_referer_cache():
    """REFERER_HOSTILE is process-wide; keep tests independent."""
    from hub.lanes.lane2_direct import REFERER_HOSTILE
    saved = set(REFERER_HOSTILE)
    REFERER_HOSTILE.clear()
    yield
    REFERER_HOSTILE.clear()
    REFERER_HOSTILE.update(saved)


class HotlinkProtectingOrigin(BaseHTTPRequestHandler):
    """200 unless a Referer arrives from a foreign host, then 403.

    `seen` records the Referer of every request, so a test can assert how many
    requests the lane made and what it sent — that is the whole contract: one
    retry, and the retry carries no Referer.
    """

    body = b""
    own_hosts = ("redgifs.com",)

    def do_GET(self):
        referer = self.headers.get("Referer")
        SEEN.append(referer)
        foreign = bool(referer) and not any(
            (referer.split("//", 1)[-1].split("/")[0] or "").endswith(h)
            for h in self.own_hosts)
        if foreign:
            payload = b"denied"
            self.send_response(403)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


class AlwaysRefusingOrigin(HotlinkProtectingOrigin):
    """403 whatever the Referer — a genuinely dead or gated URL."""

    def do_GET(self):
        SEEN.append(self.headers.get("Referer"))
        payload = b"denied"
        self.send_response(403)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@pytest.fixture
def origin_server():
    holder = {}

    def start(handler_cls, body):
        class H(handler_cls):
            pass

        H.body = body
        SEEN.clear()
        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        holder["server"] = server
        holder["thread"] = threading.Thread(target=server.serve_forever,
                                            daemon=True)
        holder["thread"].start()
        holder["port"] = server.server_address[1]
        return f"http://127.0.0.1:{server.server_address[1]}/clip.mp4"

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _enqueue(tmp_hub, url, referer=None, item_id="item-ref"):
    """Drive the lane directly: stop the pool thread first so it cannot race
    the assertions on the db (same discipline as test_lane2.py)."""
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": item_id, "url": url, "namingHint": "clip",
            "laneTag": "server-safe", "priority": 50}
    if referer:
        item["referer"] = referer
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-ref", "items": [item], "downloadRoot": "Downloads",
        "source": "extension"})
    assert r.status_code == 200


def _lane(tmp_hub):
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    return Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)


def test_foreign_referer_downloads_after_one_referer_drop(tmp_hub, pair_token,
                                                          origin_server):
    """Control first: the same origin serves 200 the moment the Referer goes."""
    from hub.lanes.lane2_direct import REFERER_HOSTILE
    body = b"z" * (512 * 1024)
    url = origin_server(HotlinkProtectingOrigin, body)
    _enqueue(tmp_hub, url, referer="https://gooned.app/u/EvaBragg")
    item = tmp_hub.db.get_item("item-ref")

    result = _lane(tmp_hub).fetch_item(item)

    assert "error" not in result, result
    assert result["bytesDone"] == len(body)
    # two requests, and the second one carried no Referer
    assert SEEN == ["https://gooned.app/u/EvaBragg", None]
    host = url.split("//", 1)[1].split("/")[0]
    assert host in REFERER_HOSTILE


def test_hostile_host_is_not_asked_twice(tmp_hub, pair_token, origin_server):
    """Once a host is known hostile, the next clip never sends the Referer."""
    from hub.lanes.lane2_direct import REFERER_HOSTILE
    body = b"q" * (256 * 1024)
    url = origin_server(HotlinkProtectingOrigin, body)
    host = url.split("//", 1)[1].split("/")[0]
    REFERER_HOSTILE.add(host)
    _enqueue(tmp_hub, url, referer="https://gooned.app/u/EvaBragg")
    item = tmp_hub.db.get_item("item-ref")

    result = _lane(tmp_hub).fetch_item(item)

    assert "error" not in result, result
    assert SEEN == [None]  # one request, no Referer


def test_a_genuinely_refusing_url_still_files_its_status(tmp_hub, pair_token,
                                                         origin_server):
    """The retry must not invent success, nor hide the code it started with."""
    body = b"q" * (256 * 1024)
    url = origin_server(AlwaysRefusingOrigin, body)
    _enqueue(tmp_hub, url, referer="https://gooned.app/u/EvaBragg")
    item = tmp_hub.db.get_item("item-ref")

    result = _lane(tmp_hub).fetch_item(item)

    # RT-4XX: the code is the status it always named; the CLASS changed. A 403
    # the origin answered is not "the hub could not reach the origin".
    assert result == {"error": "auth-wall", "code": "http-403"}
    # exactly one retry, and it is the Referer-less shape; the verdict is the
    # status the item first earned, not whatever the retry answered
    assert SEEN == ["https://gooned.app/u/EvaBragg", None]


def test_no_referer_means_no_retry(tmp_hub, pair_token, origin_server):
    """Without a Referer there is nothing to drop: one request, same verdict."""
    body = b"q" * (256 * 1024)
    url = origin_server(AlwaysRefusingOrigin, body)
    _enqueue(tmp_hub, url, referer=None)
    item = tmp_hub.db.get_item("item-ref")

    result = _lane(tmp_hub).fetch_item(item)

    assert result == {"error": "auth-wall", "code": "http-403"}
    assert SEEN == [None]
