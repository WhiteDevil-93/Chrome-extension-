"""Phase 5 transport/body controls (D31 and D36)."""
from __future__ import annotations

import asyncio

import pytest

from hub import app as hub_app
from hub.lanes import lane2_direct


def test_scoped_cookie_header_matches_host_path_secure_and_expiry():
    records = [
        {"name": "host", "value": "yes", "domain": "media.test", "hostOnly": True, "path": "/video"},
        {"name": "sibling", "value": "no", "domain": "other.test", "hostOnly": True, "path": "/"},
        {"name": "domain", "value": "yes", "domain": ".test", "hostOnly": False, "path": "/"},
        {"name": "secure", "value": "yes", "domain": "media.test", "hostOnly": True, "secure": True, "path": "/"},
        {"name": "expired", "value": "no", "domain": "media.test", "expirationDate": 1, "path": "/"},
        {"name": "wrongpath", "value": "no", "domain": "media.test", "path": "/other"},
    ]
    item = {"url": "https://media.test/video/movie.mp4", "cookieRecords": records}
    assert lane2_direct._cookie_header(item) == "host=yes; domain=yes; secure=yes"
    assert lane2_direct._cookie_header(item, "http://media.test/video/movie.mp4") == "host=yes; domain=yes"
    assert not lane2_direct._cookie_scope_matches(records[0], "https://media.test/videos/movie.mp4")
    assert lane2_direct._cookie_header({"cookies": {"legacy": "kept"}}, "https://media.test/") == "legacy=kept"


def test_scoped_cookie_records_survive_sealed_db_roundtrip_and_map_update(tmp_hub, pair_token):
    tmp_hub.app.state.worker_stop.set()
    records = [{"name": "sid", "value": "scoped", "domain": "media.test", "path": "/", "hostOnly": True}]
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-scoped-cookies",
        "items": [{
            "itemId": "item-scoped-cookies", "url": "https://media.test/video.mp4",
            "cookies": {"sid": "legacy"}, "cookieRecords": records,
        }],
        "source": "extension",
    })
    assert response.status_code == 200, response.text
    row = tmp_hub.db.get_item("item-scoped-cookies")
    assert row["cookies"] == {"sid": "legacy"}
    assert row["cookieRecords"] == records

    assert tmp_hub.db.update_item("item-scoped-cookies", cookies={"sid": "new"})
    row = tmp_hub.db.get_item("item-scoped-cookies")
    assert row["cookies"] == {"sid": "new"}
    assert row["cookieRecords"] == records


class _DeclaredBody:
    # Independent of the new constant so old-tree collection reaches D31.
    headers = {"content-length": str(4 * 1024 * 1024 + 1)}

    async def stream(self):
        raise AssertionError("declared oversize body was read before refusal")
        yield b""  # pragma: no cover - makes this an async iterator


class _ChunkedBody:
    headers = {}

    def __init__(self, pieces):
        self.pieces = pieces

    async def stream(self):
        for piece in self.pieces:
            yield piece


def test_json_body_cap_preflights_length_and_bounds_chunked_streams():
    with pytest.raises(hub_app.JsonBodyTooLarge):
        asyncio.run(hub_app._read_json_body(_DeclaredBody()))
    with pytest.raises(hub_app.JsonBodyTooLarge):
        asyncio.run(hub_app._read_json_body(_ChunkedBody([b"x" * hub_app.MAX_JSON_BODY_BYTES, b"y"])))
    assert asyncio.run(hub_app._read_json_body(_ChunkedBody([b"{", b"}"]))) == b"{}"
    response = hub_app._json_route_error(hub_app.JsonBodyTooLarge("cap"), "enqueue-invalid")
    assert response.status_code == 413
    assert response.headers["connection"] == "close"


def test_enqueue_returns_413_for_an_oversize_declared_json_body(tmp_hub, pair_token):
    body = b" " * (hub_app.MAX_JSON_BODY_BYTES + 1)
    response = tmp_hub.client.post(
        "/enqueue", content=body,
        headers={"content-type": "application/json",
                 "content-length": str(len(body))})
    assert response.status_code == 413
    assert response.json()["code"] == "enqueue-invalid"
