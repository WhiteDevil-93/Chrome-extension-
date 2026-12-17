import json
from types import SimpleNamespace

import pytest

from hub import browser_download
from hub.jobs import JobManager
from hub.lanes import Lane3Advanced


class FakeResponse:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def read(self):
        return json.dumps([{"type": "page", "webSocketDebuggerUrl": "ws://127.0.0.1/devtools"}]).encode()


class FakeSocket:
    def __init__(self, messages, out):
        self.messages = list(messages)
        self.out = out
        self.sent = []

    def send(self, text):
        message = json.loads(text)
        self.sent.append(message)
        self.out.setdefault("sent", []).append(message)

    def recv(self):
        return json.dumps(self.messages.pop(0))

    def close(self):
        pass


def _install_fakes(monkeypatch, messages):
    state = {}
    monkeypatch.setattr(browser_download.urllib.request, "urlopen", lambda *a, **k: FakeResponse())
    monkeypatch.setattr(browser_download.websocket, "create_connection",
                        lambda *a, **k: FakeSocket(messages, state))
    monkeypatch.setattr(browser_download.subprocess, "Popen",
                        lambda *a, **k: SimpleNamespace(pid=42, poll=lambda: 0))
    return state


def test_chrome_download_lands_the_file(monkeypatch, tmp_path):
    out = tmp_path / "out"
    part = out / "part.mp4.part"
    state = _install_fakes(monkeypatch, [
        {"method": "Network.responseReceived", "params": {"requestId": "r1", "response": {"url": "https://cdn.test/x.mp4", "status": 200}}},
        {"method": "Network.loadingFinished", "params": {"requestId": "r1"}},
        {"id": 5, "result": {"bufferedData": "YWJjZA=="}},
        {"id": 6, "result": {"data": "YWJjZA==", "base64Encoded": True, "eof": True}},
    ])
    out.mkdir()
    (out / "x.mp4").write_bytes(b"abcd")
    assert browser_download.download("https://cdn.test/x.mp4", {
        "executable": "chrome.exe", "profile": "E:/isolated"}, part) == 4
    assert part.read_bytes() == b"abcd"
    assert state


def test_empty_buffer_falls_back_to_get_response_body(monkeypatch, tmp_path):
    out = tmp_path / "out"
    part = out / "part.mp4.part"
    _install_fakes(monkeypatch, [
        {"method": "Network.responseReceived", "params": {"requestId": "r1", "response": {"url": "https://cdn.test/x.mp4", "status": 200}}},
        {"method": "Network.loadingFinished", "params": {"requestId": "r1"}},
        {"id": 5, "result": {"bufferedData": ""}},
        {"id": 6, "result": {"body": "YWJjZA==", "base64Encoded": True}},
    ])
    out.mkdir()
    assert browser_download.download("https://cdn.test/x.mp4", {
        "executable": "chrome.exe", "profile": "E:/isolated"}, part) == 4
    assert part.read_bytes() == b"abcd"


def test_chrome_resolves_the_pages_main_video_before_downloading(monkeypatch, tmp_path):
    out = tmp_path / "out"
    part = out / "part.mp4.part"
    candidates = json.dumps([{"index": 0, "tag": "video", "src": "https://cdn.test/main.mp4", "context": "main-player"}])
    state = _install_fakes(monkeypatch, [
        {"method": "Page.loadEventFired"},
        {"id": 5, "result": {"result": {"value": candidates}}},
        {"method": "Network.responseReceived", "params": {"requestId": "r2", "response": {"url": "https://cdn.test/main.mp4", "status": 200}}},
        {"method": "Network.loadingFinished", "params": {"requestId": "r2"}},
        {"id": 7, "result": {"stream": "s2"}},
        {"id": 8, "result": {"data": "YWJjZA==", "base64Encoded": True, "eof": True}},
    ])
    out.mkdir()
    (out / "main.mp4").write_bytes(b"abcd")
    assert browser_download.download("https://site.test/watch/1", {
        "executable": "chrome.exe", "profile": "E:/isolated"}, part) == 4
    navigations = [message["params"]["url"] for message in state["sent"]
                   if message["method"] == "Page.navigate"]
    assert navigations[-1] == "https://cdn.test/main.mp4"


def test_chrome_download_names_http_failure(monkeypatch, tmp_path):
    _install_fakes(monkeypatch, [
        {"method": "Network.responseReceived", "params": {"response": {"url": "https://cdn.test/x.mp4", "status": 404}}},
    ])
    with pytest.raises(browser_download.BrowserDownloadError) as caught:
        browser_download.download("https://cdn.test/x.mp4", {"executable": "chrome.exe"},
                                  tmp_path / "part.mp4.part")
    assert caught.value.code == "http-404"


def test_expired_items_use_chrome_instead_of_yt_dlp(tmp_hub, monkeypatch):
    calls = []

    def fake_download(url, config, part_path):
        calls.append(url)
        part_path.write_bytes(b"abcd")
        return 4

    monkeypatch.setattr("hub.browser_download.download", fake_download)
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry,
                         network_only=True, browser_config={"executable": "chrome.exe"})
    result = lane.fetch_item({
        "itemId": "item-chrome",
        "url": "https://cdn.test/fresh.mp4",
        "finalName": "fresh.mp4",
        "metadata": {"delegatePreviousStatus": "expired"},
    })
    assert result["bytesDone"] == 4
    assert calls == ["https://cdn.test/fresh.mp4"]
