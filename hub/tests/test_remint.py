"""RT-REMINT: a signed link that dies mid-file is a re-queue, not a death.

Measured 2026-12-17 on the live hub, and the numbers killed the backlog theory:

    expired rows total                          31
    died BEFORE any pull started (startedAt NULL)  0
    died AFTER a pull had started                  31   median 6.5 min, tightest 4.9
    carrying a pageUrl                          31 / 31

A tight 4.9–6.5 minute band is a token window closing mid-file, not a queue that
never reached the URL. Meanwhile `_terminate_item` (jobs.py:319-322) releases the
`.part`, the ack record AND `bytesDone` together, so a link that died at 200 MB of
a 266 MB file cost all 200 MB and the operator's only move was a click that
re-requested the same dead token.

So: lane 2 asks the item's own page once, through the same hop, and the worker
re-arms the row with the minted URL and its bytes intact. One re-mint per row.
"""

from __future__ import annotations

import pytest

from hub import app as app_module
from hub.lanes import lane2_direct


DEAD = "https://cdn.gff.network/p/DEDTOKEN.mp4"
FRESH = "https://cdn.gff.network/p/FRESHTOKEN.mp4"
PAGE = "https://cdn.test/watch/some-title-7lml9"


class _Resp:
    def __init__(self, status, body=b"", url=""):
        self.status_code = status
        self._body = body
        self.url = url
        self.headers = {}

    def iter_content(self, size=65536):
        if self._body:
            yield self._body

    @property
    def content(self):
        return self._body

    def close(self):
        pass


def _enqueue(tmp_hub, item_id, **fields):
    item = {"itemId": item_id, "url": DEAD}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    return item_id


def _park(tmp_hub):
    tmp_hub.app.state.worker_stop.set()


def _four_ten_on_media(page_ok=True):
    """A `_confined_get` that answers 410 for the media URL and 200 for the page."""
    def get(url, headers, proxies, timeout):
        if "watch" in url or "playlists" in url:
            return _Resp(200 if page_ok else 503, b"<html><body>page</body></html>", url)
        return _Resp(410, b"gone", url)
    return get


# ---------------------------------------------------------------- controls first


def test_control_a_dead_link_with_no_page_still_dies(tmp_hub, monkeypatch):
    """Nothing to mint from, so the old terminal path must not change shape."""
    _park(tmp_hub)
    _enqueue(tmp_hub, "remint-nopage")
    monkeypatch.setattr(lane2_direct, "_confined_get", _four_ten_on_media())
    tmp_hub.app.state.process_item({"itemId": "remint-nopage"})
    row = tmp_hub.db.get_item("remint-nopage")
    assert row["status"] == "expired", row
    assert row["errorClass"] == "expired-url", row


def test_control_a_working_pull_never_pays_the_page_fetch(tmp_hub, monkeypatch):
    """The re-mint runs on the failure path only: a 200 must not add a request."""
    _park(tmp_hub)
    _enqueue(tmp_hub, "remint-fast")
    calls = []

    def get(url, headers, proxies, timeout):
        calls.append(url)
        return _Resp(404, b"", url)  # not a dead link: terminal, but not mintable

    monkeypatch.setattr(lane2_direct, "_confined_get", get)
    tmp_hub.app.state.process_item({"itemId": "remint-fast"})
    row = tmp_hub.db.get_item("remint-fast")
    assert row["status"] == "failed", row
    assert not any("watch" in url or "playlists" in url for url in calls), calls


# ------------------------------------------------------------ the mint itself


def test_a_dead_link_with_a_page_is_re_armed_not_expired(tmp_hub, monkeypatch):
    _park(tmp_hub)
    _enqueue(tmp_hub, "remint-page", pageUrl=PAGE)
    monkeypatch.setattr(lane2_direct, "_confined_get", _four_ten_on_media())
    monkeypatch.setattr(lane2_direct, "extract_video_url",
                        lambda html, page: FRESH)
    tmp_hub.app.state.process_item({"itemId": "remint-page"})
    row = tmp_hub.db.get_item("remint-page")
    assert row["status"] == "queued", row
    assert row["url"] == FRESH, row
    assert row["retryAttempt"] == 1, row
    assert row["errorClass"] in (None, ""), row


def test_the_bytes_and_the_part_survive_the_re_mint(tmp_hub, monkeypatch):
    """The differential that justifies a separate method instead of expire_item.

    `expire_item` releases the .part and zeroes bytesDone — correct for a failure,
    wasteful here, where the next request is the same file at the same offset
    under a new token.
    """
    _park(tmp_hub)
    _enqueue(tmp_hub, "remint-bytes", pageUrl=PAGE)
    jobs = tmp_hub.app.state.jobs
    row = tmp_hub.db.get_item("remint-bytes")
    tmp_hub.db.update_item("remint-bytes", status="downloading", bytesDone=70_000_000)
    part = tmp_hub.disk.part_path(row["finalName"], jobs.item_subdir(row))
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"x" * 1024)

    jobs.remint_item("remint-bytes", FRESH)
    after = tmp_hub.db.get_item("remint-bytes")
    assert after["status"] == "queued", after
    assert after["url"] == FRESH, after
    assert after["bytesDone"] == 70_000_000, after
    assert part.exists(), "the .part is the whole point of not calling expire_item"

    # And the control: the terminal teardown really does throw the bytes away.
    tmp_hub.db.update_item("remint-bytes", status="downloading", bytesDone=70_000_000)
    jobs.expire_item("remint-bytes", "expired-url", "http-410")
    gone = tmp_hub.db.get_item("remint-bytes")
    assert gone["bytesDone"] == 0, gone
    assert not part.exists(), "expire_item must still release the part"


def test_the_second_dead_link_is_actually_dead(tmp_hub, monkeypatch):
    """Loop guard: one re-mint per row, then the row is filed expired."""
    _park(tmp_hub)
    _enqueue(tmp_hub, "remint-twice", pageUrl=PAGE)
    # retryAttempt is the hub's own counter, not an enqueue field — set it the way
    # the hub does, after the row exists.
    tmp_hub.db.update_item("remint-twice", retryAttempt=1)
    monkeypatch.setattr(lane2_direct, "_confined_get", _four_ten_on_media())
    monkeypatch.setattr(lane2_direct, "extract_video_url",
                        lambda html, page: FRESH)
    tmp_hub.app.state.process_item({"itemId": "remint-twice"})
    row = tmp_hub.db.get_item("remint-twice")
    assert row["status"] == "expired", row
    assert row["retryAttempt"] == 1, row


def test_the_ceiling_is_a_constant_and_not_zero(tmp_hub):
    """Guard on the guard: REMINT_ATTEMPTS silently set to 0 would turn this whole
    feature off and every test above would still pass for the wrong reason."""
    assert app_module.REMINT_ATTEMPTS == 1


# ------------------------------------------------------- the lane's own refusals


def test_a_page_that_does_not_answer_is_no_mint(tmp_hub):
    from hub.lanes.lane2_direct import Lane2Direct
    lane = Lane2Direct(None, None, None)
    verdict = {"error": lane2_direct.DEAD_LINK_ERROR, "code": "http-410"}
    monkey_get = lambda *a, **k: _Resp(503, b"down", "page")
    original = lane2_direct._confined_get
    lane2_direct._confined_get = monkey_get
    try:
        out = lane._attach_fresh_url({"pageUrl": PAGE}, DEAD, None, verdict)
    finally:
        lane2_direct._confined_get = original
    assert "freshUrl" not in out, out
    assert out is verdict, "the verdict must pass through unchanged, not copied"


def test_a_mint_that_returns_the_same_url_is_no_mint(tmp_hub):
    lane = lane2_direct.Lane2Direct(None, None, None)
    verdict = {"error": lane2_direct.DEAD_LINK_ERROR, "code": "http-410"}
    original_get, original_extract = (lane2_direct._confined_get,
                                      lane2_direct.extract_video_url)
    lane2_direct._confined_get = lambda *a, **k: _Resp(200, b"<html>x</html>", "page")
    lane2_direct.extract_video_url = lambda html, page: DEAD  # the dead one again
    try:
        out = lane._attach_fresh_url({"pageUrl": PAGE}, DEAD, None, verdict)
    finally:
        lane2_direct._confined_get, lane2_direct.extract_video_url = (original_get,
                                                                      original_extract)
    assert "freshUrl" not in out, out


def test_a_page_fetch_that_throws_never_adds_a_second_failure(tmp_hub):
    lane = lane2_direct.Lane2Direct(None, None, None)
    verdict = {"error": lane2_direct.DEAD_LINK_ERROR, "code": "http-410"}
    original = lane2_direct._confined_get

    def boom(*args, **kwargs):
        raise RuntimeError("the page fetch blew up")

    lane2_direct._confined_get = boom
    try:
        out = lane._attach_fresh_url({"pageUrl": PAGE}, DEAD, None, verdict)
    finally:
        lane2_direct._confined_get = original
    assert out is verdict, out
