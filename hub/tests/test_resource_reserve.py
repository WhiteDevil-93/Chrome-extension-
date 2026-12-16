import time

from fastapi.testclient import TestClient
from hub.app import make_app
from hub.auth import AuthManager
from hub.db import HubDB
from hub.disk import DiskManager
from hub.telemetry import Telemetry

from hub import resource_reserve


def test_disabled_reserve_does_not_read_the_machine():
    def fail():
        raise AssertionError("reader must not run")

    verdict = resource_reserve.evaluate(None, ram_reader=fail, vram_reader=fail)
    assert verdict["allowed"] is True
    assert verdict["enabled"] is False


def test_both_thresholds_must_pass():
    cfg = {"enabled": True, "ramFreeGB": 25, "vramFreeGB": 15}
    assert resource_reserve.evaluate(cfg, ram_reader=lambda: 25, vram_reader=lambda: 15)["allowed"]
    low_ram = resource_reserve.evaluate(cfg, ram_reader=lambda: 24.99, vram_reader=lambda: 15)
    assert low_ram["reasons"] == ["ram-reserved"]
    low_vram = resource_reserve.evaluate(cfg, ram_reader=lambda: 25, vram_reader=lambda: 14.99)
    assert low_vram["reasons"] == ["vram-reserved"]


def test_an_unknown_resource_fails_closed():
    cfg = {"enabled": True, "ramFreeGB": 25, "vramFreeGB": 15}

    def fail():
        raise OSError("unavailable")

    verdict = resource_reserve.evaluate(cfg, ram_reader=fail, vram_reader=fail)
    assert verdict["allowed"] is False
    assert verdict["reasons"] == ["ram-unknown", "vram-unknown"]


def test_the_pump_holds_and_releases_queued_work(tmp_path, monkeypatch):
    resources = {"ram": 6.68, "vram": 0.801}
    monkeypatch.setattr(resource_reserve, "free_ram_gb", lambda: resources["ram"])
    monkeypatch.setattr(resource_reserve, "free_vram_gb", lambda: resources["vram"])
    config = {
        "token": "reserve-test",
        "nonce": "reserve-nonce",
        "paired_origin": None,
        "root_dir": str(tmp_path / "root"),
        "port": 0,
        "maxWorkers": 1,
        "resourceReserve": {"enabled": True, "ramFreeGB": 25, "vramFreeGB": 15},
        "widepipe": {"enabled": False, "engines": {}},
    }
    db = HubDB(tmp_path / "hub.db")
    app = make_app(
        config=config,
        db=db,
        disk=DiskManager(tmp_path / "root"),
        telemetry=Telemetry(db),
        auth=AuthManager(config["token"], None, config["nonce"]),
    )
    try:
        with TestClient(app) as client:
            client.headers["authorization"] = "Bearer reserve-test"
            client.headers["origin"] = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
            response = client.post("/enqueue", json={
                "jobId": "job-reserve",
                "items": [{"itemId": "item-reserve", "url": "http://127.0.0.1:1/x.mp4"}],
            })
            assert response.status_code == 200, response.text
            time.sleep(1.5)
            assert db.get_item("item-reserve")["status"] == "queued"
            assert db.list_attempts("item-reserve") == []
            summary = client.get("/api/summary").json()["resourceReserve"]
            assert summary["allowed"] is False
            assert summary["reasons"] == ["ram-reserved", "vram-reserved"]

            resources.update(ram=30, vram=16)
            deadline = time.time() + 15
            while time.time() < deadline:
                if db.get_item("item-reserve")["status"] == "failed":
                    break
                time.sleep(0.1)
            assert db.get_item("item-reserve")["status"] == "failed"
            assert len(db.list_attempts("item-reserve")) == 1
    finally:
        app.state.worker_stop.set()
        app.state.worker_handle["thread"].join(timeout=5)
        db.close()
