"""Lane-3 advanced — yt-dlp subprocess, degrade flag, and the worker's lane pick."""

import stat
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from hub.binaries import probe_binaries
from hub.jobs import JobManager
from hub.lanes import Lane3Advanced

# A stub yt-dlp, so the two end-to-end tests below are deterministic: they
# exercise the real subprocess path (Popen, part-file sampling, landing)
# without needing a working real yt-dlp on this box. A half-broken real
# install — e.g. a Windows shim the POSIX test interpreter cannot drive —
# used to turn the probe green and then fail the fetch with a
# {"error": "hub-offline"} result. _resolve() honours ABLIERATED_YTDLP_PATH
# over PATH (M-47), which is the injection point.
_STUB = """#!{python}
import sys
import urllib.request

args = [a.strip('"') for a in sys.argv[1:]]
out = args[args.index("-o") + 1]
url = next(a for a in args if a.startswith("http"))
with urllib.request.urlopen(url) as resp, open(out, "wb") as fh:
    fh.write(resp.read())
sys.exit(0)
"""


@pytest.fixture
def stub_yt_dlp(tmp_path, monkeypatch):
    """Point the probe at a stdlib-only yt-dlp stand-in for this test."""
    stub = tmp_path / "stub-ytdlp.py"
    stub.write_text(_STUB.format(python=sys.executable))
    if sys.platform == "win32":
        # Windows .cmd shim so the stub is spawnable without a shebang.
        shim = tmp_path / "stub-ytdlp.cmd"
        shim.write_text(f'@"{sys.executable}" "{stub}" %*\n')
        target = shim
    else:
        target = stub
        target.chmod(target.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    monkeypatch.setenv("ABLIERATED_YTDLP_PATH", str(target))
    # probe_binaries() may be called from the hub worker thread; the env read
    # happens per call, so setting it here is enough.
    assert probe_binaries().get("yt-dlp"), "stub not resolved via env override"


class DirectOrigin(BaseHTTPRequestHandler):
    """Serves a fixed body as a direct media file."""

    body = b""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.fixture
def origin_server():
    holder = {}

    def start(handler_cls, body):
        class H(handler_cls):
            pass

        H.body = body
        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        holder["server"] = server
        holder["thread"] = threading.Thread(target=server.serve_forever, daemon=True)
        holder["thread"].start()
        return f"http://127.0.0.1:{server.server_address[1]}/video.mp4"

    yield start

    if holder.get("server"):
        holder["server"].shutdown()


def _enqueue(tmp_hub, url, item_id="item-lane3", lane_tag="advanced"):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{
            "itemId": item_id,
            "url": url,
            "namingHint": "test-video",
            "laneTag": lane_tag,
            "priority": 50,
        }],
        "downloadRoot": "Downloads",
        "source": "extension",
    })
    assert r.status_code == 200


def _wait_for_settled(tmp_hub, item_id, timeout=60):
    """The hub worker runs concurrently with the test's own fetch, so disk
    assertions wait until the item reaches a terminal state."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        status = (tmp_hub.db.get_item(item_id) or {}).get("status")
        if status in ("complete", "failed", "cancelled"):
            return status
        time.sleep(0.25)
    return None


def _landed(tmp_hub, item):
    """Bytes on disk — .part while in flight, final once the hub renamed it."""
    part = tmp_hub.disk.part_path(item["finalName"], "Downloads")
    if part.exists():
        return part.stat().st_size
    return tmp_hub.disk.final_path(item["finalName"], "Downloads").stat().st_size


def test_lane3_subprocess_writes_part(tmp_hub, pair_token, origin_server, stub_yt_dlp):
    """advanced item + a resolvable yt-dlp → the subprocess fills the hub's .part."""
    body = b"z" * (2 * 1024 * 1024)
    url = origin_server(DirectOrigin, body)
    _enqueue(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    item = tmp_hub.db.get_item("item-lane3")

    result = lane3.fetch_item(item)

    assert result["degraded"] is False
    assert result["bytesDone"] == len(body)
    assert _wait_for_settled(tmp_hub, "item-lane3") == "complete"
    assert _landed(tmp_hub, item) == len(body)


def test_lane3_reports_progress_while_the_subprocess_runs(tmp_hub, pair_token, monkeypatch):
    """A long yt-dlp run must tick bytesDone, not sit at 0 until it exits."""
    from pathlib import Path

    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    monkeypatch.setattr("hub.lanes.lane3_advanced.LANE3_POLL_SEC", 0.01)

    class FakeYtDlp:
        """Writes 1 KiB more per poll and exits after three of them."""

        def __init__(self, cmd, **_kwargs):
            self.part = Path(cmd[cmd.index("-o") + 1])
            self.ticks = 0
            self.returncode = None

        def poll(self):
            if self.ticks >= 3:
                self.returncode = 0
                return 0
            self.ticks += 1
            with open(self.part, "ab") as handle:
                handle.write(b"x" * 1024)
            return None

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            self.returncode = -9

    monkeypatch.setattr("hub.lanes.lane3_advanced.subprocess.Popen", FakeYtDlp)

    _enqueue(tmp_hub, "https://lane3.invalid/video.mp4")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)

    progress = []
    result = lane3.fetch_item(
        tmp_hub.db.get_item("item-lane3"), on_progress=lambda _id, done: progress.append(done)
    )

    assert progress, "the run reported no progress at all"
    assert progress == sorted(progress), f"progress went backwards: {progress}"
    assert result["bytesDone"] == 3 * 1024
    assert progress[-1] == 3 * 1024


def test_lane3_kills_a_subprocess_that_overruns_the_budget(tmp_hub, pair_token, monkeypatch):
    """The 3600 s ceiling still ends in a classified failure, not a held worker."""
    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    monkeypatch.setattr("hub.lanes.lane3_advanced.LANE3_TIMEOUT_SEC", 0.05)
    monkeypatch.setattr("hub.lanes.lane3_advanced.LANE3_POLL_SEC", 0.01)

    class NeverEnds:
        returncode = None

        def __init__(self, cmd, **_kwargs):
            self.killed = False

        def poll(self):
            return None

        def wait(self, timeout=None):
            return None

        def kill(self):
            self.killed = True

    monkeypatch.setattr("hub.lanes.lane3_advanced.subprocess.Popen", NeverEnds)

    _enqueue(tmp_hub, "https://lane3.invalid/slow.mp4")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)

    result = lane3.fetch_item(tmp_hub.db.get_item("item-lane3"))

    assert result == {"error": "hub-offline", "code": "yt-dlp-timeout"}


def test_lane3_degrades_without_yt_dlp(tmp_hub, pair_token, monkeypatch):
    """No yt-dlp on PATH → degrade status, no download attempted."""
    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {})

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    assert lane3.available() is False

    _enqueue(tmp_hub, "https://lane3.invalid/video.mp4")

    result = lane3.fetch_item(tmp_hub.db.get_item("item-lane3"))

    assert result["degraded"] is True
    assert result["reason"] == "yt-dlp not found on PATH"
    assert "bytesDone" not in result


def test_lane3_names_the_oserror_it_hit_not_just_its_class(tmp_hub, pair_token, monkeypatch):
    """RT-LANE3NAMED: a subprocess that never launched was filed as bare
    `FileNotFoundError`, which throws away the only part an operator can act
    on. Control: test_lane3_degrades_without_yt_dlp above covers the honest
    missing-binary path (probe says no) and must not move — this is the case
    where probe said YES and the launch still failed."""
    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries",
                        lambda: {"yt-dlp": "yt-dlp"})

    def exploding_popen(*args, **kwargs):
        raise OSError(2, "The system cannot find the file specified")

    monkeypatch.setattr("hub.lanes.lane3_advanced.subprocess.Popen", exploding_popen)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    _enqueue(tmp_hub, "https://lane3.invalid/video.mp4")

    result = lane3.fetch_item(tmp_hub.db.get_item("item-lane3"))

    assert result["error"] == "engine-failed"   # RT-ADVCLASS: was hub-offline
    assert result["code"].startswith("FileNotFoundError: ")
    assert "system cannot find the file specified" in result["code"]


def test_advanced_item_routes_to_lane3(tmp_hub, pair_token, origin_server, monkeypatch, stub_yt_dlp):
    """The worker pool picks lane 3 for an advanced item, not lane 2."""
    calls = []
    original = Lane3Advanced.fetch_item

    def witness(self, item, on_progress=None):
        calls.append(item["itemId"])
        return original(self, item, on_progress=on_progress)

    monkeypatch.setattr(Lane3Advanced, "fetch_item", witness)

    body = b"w" * 4096
    url = origin_server(DirectOrigin, body)
    _enqueue(tmp_hub, url, item_id="item-lane3-route")

    assert _wait_for_settled(tmp_hub, "item-lane3-route") == "complete"
    assert calls == ["item-lane3-route"], "advanced item never reached lane 3"
    assert _landed(tmp_hub, tmp_hub.db.get_item("item-lane3-route")) == len(body)


def test_yt_dlp_is_launched_without_a_console_window(tmp_hub, pair_token, monkeypatch):
    seen = {}

    class Immediate:
        def __init__(self, cmd, **kwargs):
            seen.update(kwargs)
            self.returncode = 0

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr("hub.lanes.lane3_advanced.subprocess.Popen", Immediate)
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)
    part = tmp_hub.disk.part_path("hidden.mp4", "Downloads")
    assert lane3._run(["yt-dlp", "-o", str(part), "u"], part, "item-hidden", None) == (0, "", False)
    assert seen["creationflags"] == getattr(subprocess, "CREATE_NO_WINDOW", 0)


def test_network_only_yt_dlp_never_merges_on_the_desktop(tmp_hub, pair_token, monkeypatch):
    seen = {}

    class Immediate:
        def __init__(self, cmd, **kwargs):
            seen["cmd"] = cmd
            self.returncode = 0

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr("hub.lanes.lane3_advanced.subprocess.Popen", Immediate)
    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    _enqueue(tmp_hub, "https://lane3.invalid/network-only.mp4")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry, network_only=True)
    lane3.fetch_item(tmp_hub.db.get_item("item-lane3"))
    for flag in ("--format", "bestvideo+bestaudio/best", "--reject-title", "--hls-prefer-native"):
        assert flag in seen["cmd"]


def test_expired_network_only_item_uses_yt_dlp_not_a_page_player(tmp_hub, monkeypatch):
    seen = {}

    def fake_run(self, cmd, part_path, item_id, on_progress):
        seen["cmd"] = cmd
        part_path.write_bytes(b"main video")
        return 0, "", False

    monkeypatch.setattr("hub.lanes.lane3_advanced.probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    monkeypatch.setattr(Lane3Advanced, "_run", fake_run)
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane3 = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry, network_only=True)
    result = lane3.fetch_item({
        "itemId": "item-expired",
        "url": "https://site.test/watch/main",
        "finalName": "main.mp4",
        "metadata": {"delegatePreviousStatus": "expired"},
    })
    assert result["bytesDone"] == len(b"main video")
    assert seen["cmd"][-1] == "https://site.test/watch/main"
