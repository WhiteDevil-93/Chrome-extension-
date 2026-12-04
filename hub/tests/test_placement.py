"""Where the hub puts things: default root, and the Tor leaf that keeps exits apart."""

from __future__ import annotations

from hub.__main__ import _default_root
from hub.jobs import JobManager


def test_default_root_follows_the_library_target(tmp_path, monkeypatch):
    """The host's recorded target is the folder the operator chose and watches."""
    monkeypatch.setattr("hub.__main__.REPO_ROOT", tmp_path)
    (tmp_path / "native-host").mkdir()
    (tmp_path / "native-host" / "library-target.txt").write_text(
        "\\\\10.254.46.1\\A\\Downloads\\Ablierated\n", encoding="utf-8"
    )

    assert _default_root() == "\\\\10.254.46.1\\A\\Downloads\\Ablierated"


def test_default_root_without_a_target_stays_in_the_profile(tmp_path, monkeypatch):
    monkeypatch.setattr("hub.__main__.REPO_ROOT", tmp_path)
    assert _default_root().replace("/", "\\").endswith("Downloads\\Ablierated")


def test_a_proxy_item_takes_the_tor_leaf_under_the_requested_folder():
    assert JobManager._subdir_for("socks5h://127.0.0.1:9150", "Sex.com") == "Sex.com/Tor"
    assert JobManager._subdir_for("socks5h://127.0.0.1:9150", None) == "Tor"


def test_clearnet_items_keep_the_requested_folder_untouched():
    assert JobManager._subdir_for(None, "Sex.com") == "Sex.com"
    assert JobManager._subdir_for(None, None) is None


def test_item_subdir_reads_the_job_root_and_adds_the_leaf(tmp_hub, pair_token):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-tor-leaf",
        "items": [{
            "itemId": "item-tor-leaf",
            "url": "https://example.test/video.mp4",
            "namingHint": "clip",
            "laneTag": "server-safe",
            "proxy": "socks5h://127.0.0.1:9150",
        }],
        "downloadRoot": "PlacementCheck",
        "source": "extension",
    })
    assert response.status_code == 200

    item = tmp_hub.db.get_item("item-tor-leaf")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    assert jobs.item_subdir(item) == "PlacementCheck/Tor"
