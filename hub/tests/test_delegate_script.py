import importlib.util
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "delegate_to_desktop",
    Path(__file__).resolve().parents[2] / "scripts" / "delegate_to_desktop.py",
)
delegator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(delegator)


def _credentials(service, _account):
    return "token-for-" + service


def test_reserve_refusal_never_touches_the_laptop_queue():
    with patch.object(delegator.keyring, "get_password", side_effect=_credentials), \
         patch.object(delegator, "get", return_value=(200, {
             "resourceReserve": {"enabled": True, "allowed": False,
                                 "reasons": ["ram-reserved"]}})), \
         patch.object(delegator, "post") as post:
        assert delegator.delegate("laptop", "desktop", 2) == 0
        post.assert_not_called()


def test_successful_handoff_uses_the_desktop_tor_port():
    held = {"item": {"itemId": "item-1", "url": "https://cdn.test/a.mp4",
                     "proxy": "127.0.0.1:9055"}, "event": {}}
    calls = []

    def get(base, _token, path, timeout=20):
        if path == "/api/summary":
            return 200, {"resourceReserve": {"enabled": True, "allowed": True}}
        return 200, [{"itemId": "item-1", "jobId": "job-1", "url": "https://cdn.test/a.mp4"}]

    def post(base, _token, path, payload, timeout=20):
        calls.append((base, path, payload))
        if path == "/api/delegate":
            return 200, held
        return 200, {"ok": True}

    with patch.object(delegator.keyring, "get_password", side_effect=_credentials), \
         patch.object(delegator, "get", side_effect=get), \
         patch.object(delegator, "post", side_effect=post):
        assert delegator.delegate("laptop", "desktop", 1) == 1
    enqueue = next(call for call in calls if call[0] == "desktop" and call[1] == "/enqueue")
    assert enqueue[2]["items"][0]["proxy"] == "127.0.0.1:9050"
    assert enqueue[2]["source"] == "desktop-delegate"


def test_failed_desktop_enqueue_releases_the_laptop_hold():
    calls = []

    def get(base, _token, path, timeout=20):
        if path == "/api/summary":
            return 200, {"resourceReserve": {"enabled": True, "allowed": True}}
        return 200, [{"itemId": "item-1", "jobId": "job-1", "url": "https://cdn.test/a.mp4"}]

    def post(base, _token, path, payload, timeout=20):
        calls.append((base, path))
        if path == "/api/delegate":
            return 200, {"item": {"itemId": "item-1", "url": "https://cdn.test/a.mp4"}}
        if base == "desktop":
            return 500, {"error": "full"}
        return 200, {"status": "queued"}

    with patch.object(delegator.keyring, "get_password", side_effect=_credentials), \
         patch.object(delegator, "get", side_effect=get), \
         patch.object(delegator, "post", side_effect=post):
        assert delegator.delegate("laptop", "desktop", 1) == 0
    assert ("laptop", "/api/delegate/release") in calls


def test_expired_rows_are_offered_only_when_capacity_opens():
    calls = []

    def get(base, _token, path, timeout=20):
        if path == "/api/summary":
            return 200, {"maxWorkers": 1, "activeBacklog": 0,
                         "resourceReserve": {"enabled": True, "allowed": True}}
        if "status=expired" in path:
            return 200, [{"itemId": "item-dead", "jobId": "job-dead",
                          "url": "https://cdn.test/dead.mp4", "status": "expired"}]
        return 200, []

    def post(base, _token, path, payload, timeout=20):
        calls.append((base, path, payload))
        if path == "/api/delegate":
            return 200, {"item": {"itemId": "item-dead", "url": "https://cdn.test/dead.mp4",
                                  "pageUrl": "https://site.test/watch/dead"},
                         "previousStatus": "expired"}
        return 200, {"ok": True}

    with patch.object(delegator.keyring, "get_password", side_effect=_credentials), \
         patch.object(delegator, "get", side_effect=get), \
         patch.object(delegator, "post", side_effect=post):
        assert delegator.delegate("laptop", "desktop", 1) == 1
    assert any(base == "desktop" and path == "/enqueue" for base, path, _ in calls)
    payload = next(payload for base, path, payload in calls
                   if base == "desktop" and path == "/enqueue")
    assert payload["items"][0]["metadata"]["delegatePreviousStatus"] == "expired"
    assert payload["items"][0]["referer"] == "https://site.test/watch/dead"
    assert not any(path == "/remint" for _base, path, _ in calls)


def test_manifest_and_drm_jobs_stay_on_the_laptop():
    enqueued = []

    def get(base, _token, path, timeout=20):
        if path == "/api/summary":
            return 200, {"maxWorkers": 1, "activeBacklog": 0,
                         "resourceReserve": {"enabled": True, "allowed": True}}
        return 200, [
            {"itemId": "item-manifest", "jobId": "job-m", "url": "https://cdn.test/a.m3u8"},
            {"itemId": "item-direct", "jobId": "job-d", "url": "https://cdn.test/a.mp4"},
        ]

    def post(base, _token, path, payload, timeout=20):
        if base == "desktop" and path == "/enqueue":
            enqueued.append(payload["items"][0]["itemId"])
        if path == "/api/delegate":
            item_id = payload["itemId"]
            return 200, {"item": {"itemId": item_id,
                                  "url": f"https://cdn.test/{item_id}.mp4"},
                         "previousStatus": "queued"}
        return 200, {"ok": True}

    with patch.object(delegator.keyring, "get_password", side_effect=_credentials), \
         patch.object(delegator, "get", side_effect=get), \
         patch.object(delegator, "post", side_effect=post):
        assert delegator.delegate("laptop", "desktop", 2) == 1
    assert enqueued == ["item-direct"]


def test_full_desktop_pool_waits_instead_of_queuing_more_work():
    with patch.object(delegator.keyring, "get_password", side_effect=_credentials), \
         patch.object(delegator, "get", return_value=(200, {
             "maxWorkers": 1, "activeBacklog": 1,
             "resourceReserve": {"enabled": True, "allowed": True}})) as get, \
         patch.object(delegator, "post") as post:
        assert delegator.delegate("laptop", "desktop", 4) == 0
        get.assert_called_once()
        post.assert_not_called()
