"""Cookies travel with an item: stored at enqueue, sent by both lanes."""

from http.server import BaseHTTPRequestHandler

from hub.jobs import JobManager
from hub.lanes import Lane2Direct, Lane3Advanced
from test_lane2 import origin_server  # noqa: F401  (fixture re-export)


class CookieEcho(BaseHTTPRequestHandler):
    body = b"c" * 2048
    seen = []

    def do_GET(self):
        type(self).seen.append(self.headers.get("Cookie"))
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def _enqueue(tmp_hub, url, item_id="item-cookie", cookies=None, referer=None):
    item = {
        "itemId": item_id,
        "url": url,
        "namingHint": "clip",
        "laneTag": "server-safe",
        "priority": 50,
    }
    if cookies:
        item["cookies"] = cookies
    if referer:
        item["referer"] = referer
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [item],
        "source": "extension",
    })
    assert response.status_code == 200


def test_enqueue_stores_the_jar(tmp_hub, pair_token):
    _enqueue(tmp_hub, "https://cdn.test/video.mp4", cookies={"CloudFront-Policy": "p"})
    assert tmp_hub.db.get_item("item-cookie")["cookies"] == {"CloudFront-Policy": "p"}


def test_an_item_without_a_jar_has_none(tmp_hub, pair_token):
    _enqueue(tmp_hub, "https://cdn.test/video.mp4")
    assert tmp_hub.db.get_item("item-cookie")["cookies"] is None


def test_lane2_sends_the_cookie_header(tmp_hub, pair_token, origin_server):  # noqa: F811
    CookieEcho.seen = []
    url = origin_server(CookieEcho, CookieEcho.body)
    _enqueue(tmp_hub, url, cookies={"CloudFront-Key-Pair-Id": "K2"}, referer="https://site.test/p")

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)
    result = lane.fetch_item(tmp_hub.db.get_item("item-cookie"))

    assert not result.get("error"), result
    assert "CloudFront-Key-Pair-Id=K2" in (CookieEcho.seen[0] or "")


def test_lane3_passes_the_jar_as_a_cookie_file(tmp_hub, pair_token, monkeypatch):
    seen = {}

    class FakeProc:
        returncode = 0

        def __init__(self, cmd, **_kwargs):
            seen["cmd"] = cmd
            if "--cookies" in cmd:
                path = cmd[cmd.index("--cookies") + 1]
                with open(path, encoding="utf-8") as f:
                    seen["cookies"] = f.read()

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

        def kill(self):
            pass

    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    monkeypatch.setattr("hub.lanes.lane3_advanced.subprocess.Popen", FakeProc)

    _enqueue(tmp_hub, "https://cdn.test/video.mp4", cookies={"a": "1", "b": "2"})
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    lane.fetch_item(tmp_hub.db.get_item("item-cookie"))

    cmd = seen["cmd"]
    # The jar rides in a temp file, not on the command line: a process table
    # lists the command, so the cookies must not be there.
    assert "--add-header" not in cmd
    assert "--cookies" in cmd
    assert "a\t1" in seen["cookies"] and "b\t2" in seen["cookies"]


# origin_server is imported for re-export; keep linters from calling it unused.
def test_origin_fixture_is_the_lane2_one(origin_server):  # noqa: F811
    assert callable(origin_server)
