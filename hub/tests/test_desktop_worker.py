import json
import urllib.error

from hub import desktop_worker


def test_desktop_snapshot_keeps_credentials_and_headers_out(monkeypatch):
    summary = {"total": 3, "activeBacklog": 1, "maxWorkers": 1,
               "statusCounts": {"complete": 2}, "token": "never-copy"}
    row = {"itemId": "item-1", "url": "https://cdn.test/a.mp4", "status": "complete",
           "cookies": {"sid": "never-copy"}, "headers": {"authorization": "never-copy"},
           "finalName": "a.mp4", "bytesDone": 12}
    calls = []
    for _path in ("/api/summary", "/api/jobs?limit=20"):
        calls.append(_path)
    monkeypatch.setattr(desktop_worker.keyring, "get_password", lambda *_: "test-only")
    original = desktop_worker._get
    desktop_worker._get = lambda _base, _token, path: summary if path == "/api/summary" else [row]
    try:
        body = desktop_worker.snapshot("http://127.0.0.1:18791")
    finally:
        desktop_worker._get = original
    assert body["online"] is True
    assert body["summary"]["total"] == 3
    assert body["jobs"][0]["finalName"] == "a.mp4"
    assert "cookies" not in body["jobs"][0]
    assert "headers" not in body["jobs"][0]
    assert "never-copy" not in json.dumps(body)


def test_desktop_snapshot_is_explicitly_offline(monkeypatch):
    monkeypatch.setattr(desktop_worker.keyring, "get_password", lambda *_: "token")
    monkeypatch.setattr(desktop_worker, "_get",
                        lambda *_: (_ for _ in ()).throw(urllib.error.URLError("down")))
    body = desktop_worker.snapshot("http://127.0.0.1:18791")
    assert body == {"online": False, "error": "desktop-unreachable", "jobs": []}


def test_desktop_route_uses_loopback_and_laptop_auth(tmp_hub, pair_token, monkeypatch):
    tmp_hub.config["desktopWorker"] = {"enabled": True, "base": "http://127.0.0.1:18791"}
    monkeypatch.setattr(desktop_worker, "snapshot",
                        lambda _base: {"online": True, "summary": {"total": 1}, "jobs": []})
    response = tmp_hub.client.get("/api/desktop")
    assert response.status_code == 200
    assert response.json()["enabled"] is True
    assert response.json()["summary"]["total"] == 1
    tmp_hub.config["desktopWorker"]["base"] = "https://example.com"
    assert tmp_hub.client.get("/api/desktop").status_code == 400
