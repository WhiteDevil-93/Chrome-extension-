"""The scraped record rides with a hub item and lands as a sidecar beside the file."""

import json

from hub.jobs import JobManager
from hub.lanes import Lane2Direct
from test_lane2 import RangeHonoringOrigin, origin_server  # noqa: F401  (fixture)


def _enqueue(tmp_hub, url, item_id="item-meta", naming_hint="Presley elise - scene", metadata=None):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{
            "itemId": item_id,
            "url": url,
            "namingHint": naming_hint,
            "laneTag": "server-safe",
            "priority": 50,
            "metadata": metadata,
        }],
        "source": "extension",
    })
    assert response.status_code == 200


def test_the_naming_hint_becomes_the_file_name(tmp_hub, pair_token):
    """A manifest's leaf is "video.m3u8" — every one of them. The hint must win."""
    _enqueue(tmp_hub, "https://cdn.test/1045825/video.m3u8")
    assert tmp_hub.db.get_item("item-meta")["finalName"].startswith("Presley elise - scene")


def test_the_record_is_stored(tmp_hub, pair_token):
    _enqueue(tmp_hub, "https://cdn.test/video.mp4", metadata={"figcaption": "Presley elise"})
    assert tmp_hub.db.get_item("item-meta")["metadata"] == {"figcaption": "Presley elise"}


def test_completion_writes_the_sidecar_beside_the_file(tmp_hub, pair_token, origin_server):  # noqa: F811
    url = origin_server(RangeHonoringOrigin, b"m" * 4096)
    _enqueue(tmp_hub, url, metadata={"figcaption": "Presley elise", "pageUrl": "https://sex.com/en/videos/1"})

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)
    item = tmp_hub.db.get_item("item-meta")
    result = lane.fetch_item(item)
    assert not result.get("error"), result

    jobs.db.update_item("item-meta", bytesTotal=4096, bytesDone=4096)
    jobs.complete_item("item-meta")

    final = tmp_hub.disk.final_path(item["finalName"])
    sidecar = final.parent / ".metadata" / (final.stem + ".json")
    assert sidecar.is_file(), "no sidecar written"
    record = json.loads(sidecar.read_text(encoding="utf-8"))
    assert record["figcaption"] == "Presley elise"
    assert record["pageUrl"] == "https://sex.com/en/videos/1"
    assert record["savedPath"] == str(final)
    assert record["savedAt"]


def test_a_completion_without_a_record_writes_nothing(tmp_hub, pair_token, origin_server):  # noqa: F811
    url = origin_server(RangeHonoringOrigin, b"n" * 1024)
    _enqueue(tmp_hub, url)

    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    lane = Lane2Direct(tmp_hub.disk, jobs, tmp_hub.telemetry)
    item = tmp_hub.db.get_item("item-meta")
    lane.fetch_item(item)
    jobs.db.update_item("item-meta", bytesTotal=1024, bytesDone=1024)
    jobs.complete_item("item-meta")

    final = tmp_hub.disk.final_path(item["finalName"])
    assert not (final.parent / ".metadata").exists()
