"""ItemInput.headers ride the wire: stored at enqueue, sent by both lanes.

M-116 promised the dict "rides the wire, gets persisted, and becomes
headers"; before the v10 column the schema accepted it and the worker
dropped it on the floor — a client that sent a captured header set
believed it rode, and nothing ever said otherwise.
"""

from __future__ import annotations

import time
from http.server import BaseHTTPRequestHandler

import pytest
from test_lane2 import origin_server  # noqa: F401  (fixture re-export)


class HeaderEcho(BaseHTTPRequestHandler):
    body = b"h" * 2048
    seen = []

    def do_GET(self):
        type(self).seen.append(dict(self.headers))
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def _enqueue(tmp_hub, url, item_id, headers=None):
    item = {
        "itemId": item_id,
        "url": url,
        "namingHint": "clip",
        "laneTag": "server-safe",
        "priority": 50,
    }
    if headers:
        item["headers"] = headers
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [item],
        "source": "extension",
    })
    assert response.status_code == 200


def _wait_settled(tmp_hub, item_id, timeout=30):
    deadline = time.time() + timeout
    item = None
    while time.time() < deadline:
        item = tmp_hub.db.get_item(item_id)
        if item and item.get("status") in ("complete", "failed"):
            return item
        time.sleep(0.1)
    raise AssertionError(f"{item_id} did not settle")


def test_enqueue_stores_the_headers(tmp_hub, pair_token):
    _enqueue(tmp_hub, "https://cdn.test/video.mp4", "item-hdr",
             headers={"X-Custom-Test": "rides"})
    assert tmp_hub.db.get_item("item-hdr")["headers"] == {"X-Custom-Test": "rides"}


def test_headers_are_sealed_at_rest_like_the_jar(tmp_hub, pair_token):
    _enqueue(tmp_hub, "https://cdn.test/video.mp4", "item-hdr-sealed",
             headers={"Cookie": "session=secret-value"})
    row = tmp_hub.db.conn.execute(
        "SELECT headers FROM items WHERE itemId=?", ("item-hdr-sealed",)).fetchone()
    assert row and row[0] and "secret-value" not in row[0]


def test_lane2_sends_the_item_headers(tmp_hub, pair_token, origin_server):  # noqa: F811
    HeaderEcho.seen = []
    url = origin_server(HeaderEcho, HeaderEcho.body)
    _enqueue(tmp_hub, url, "item-hdr-wire",
             headers={"X-Custom-Test": "rides-the-wire"})
    item = _wait_settled(tmp_hub, "item-hdr-wire")
    assert item["status"] == "complete", item
    assert any(entry.get("X-Custom-Test") == "rides-the-wire"
               for entry in HeaderEcho.seen), HeaderEcho.seen


def test_lane3_header_list_merges_item_headers_last():
    from hub.lanes.lane3_widepipe import Lane3Widepipe

    lane = Lane3Widepipe({}, None, None, None)
    headers = lane._headers({
        "url": "http://127.0.0.1/x.mpd",
        "referer": "http://127.0.0.1/page",
        "cookies": {"session": "abc"},
        "metadata": {"csrf": "tok"},
        "headers": {"X-Custom": "v", "cookie": "override=2"},
    })
    lowered = {name.lower(): value for name, value in headers}
    assert lowered["x-custom"] == "v"
    assert lowered["cookie"] == "override=2"  # item headers win over the jar
    assert len([n for n, _ in headers if n.lower() == "cookie"]) == 1
    assert lowered["x-csrf-token"] == "tok"


def test_lane2_header_dict_merges_item_headers_last():
    from hub.lanes.lane2_direct import _browser_headers

    headers = _browser_headers({
        "referer": "http://x/page",
        "cookies": {"a": "1"},
        "headers": {"X-Custom": "v", "cookie": "b=2"},
    })
    assert headers["X-Custom"] == "v"
    assert headers["cookie"] == "b=2"
    assert "Cookie" not in headers  # replaced case-insensitively, not duplicated
    assert headers["Referer"] == "http://x/page"


def test_a_header_the_wire_cannot_carry_is_named_not_a_codec_error(tmp_hub):
    """Audit 2.4: HTTP headers travel as latin-1 (urllib and requests both
    encode them so). A captured value outside that range used to die at
    socket send as a bare UnicodeEncodeError — naming the codec but not the
    header — and on lane 2's proxy loop it surfaced as "hub-offline". The
    header is now named before the first request goes out."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct
    from hub.lanes.lane2_direct import HeaderEncodeError, _browser_headers

    with pytest.raises(HeaderEncodeError) as caught:
        _browser_headers({"headers": {"x-csrf-token": "tökén-漢字"}})
    assert "x-csrf-token" in str(caught.value)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane2 = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)
    result = lane2.fetch_item({
        "itemId": "item-hdr-latin1", "url": "https://cdn.test/video.mp4",
        "finalName": "clip.mp4", "headers": {"x-csrf-token": "tökén-漢字"}})
    assert result["error"] == "engine-failed"
    assert "x-csrf-token" in result["code"]