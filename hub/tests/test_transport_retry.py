"""RT-TRANSPORTRETRY: the segment lane's documented retry never covered the
failure it was written for.

Measured on the live hub 2026-12-16, not inferred. Every one of the **36** rows
the widepipe segment lane filed with a code of `segment fetch: <Exc>` carried
`bytesDone=0` AND `segmentsFetched=0` — so not one had finished a segment when it
died, and the manifest (the lane's FIRST request) was a legal suspect for all 36
while being the only request in the lane with no retry at all.

Then the decisive probe, against the real code:

    SEGMENT_ATTEMPTS = 3
    requests actually issued by _download_one = 1

The budget existed and was never spent, because the attempt loop catches
`SegmentError` and a dead socket does not raise `SegmentError`: `_download_one`
re-raises requests' own exception (ConnectionError, ReadTimeout, SSLError,
ChunkedEncodingError — the entire live census), which steps straight over the loop
and out to `fetch()`'s catch-all.

These tests pin both halves: the retry now reaches transport deaths, and the code
says which request died instead of guessing "segment".
"""

from __future__ import annotations

import pytest
import requests

from hub.lanes import widepipe_segments as ws

MANIFEST_URL = "https://cdn.test/v/a.mpd"

DASH = """<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
 <Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <Representation id="v" height="120" bandwidth="1000">
   <BaseURL>https://cdn.test/v/</BaseURL>
   <SegmentList>
    <Initialization sourceURL="init.m4s" />
    <SegmentURL media="seg0.m4s" />
   </SegmentList>
  </Representation>
 </AdaptationSet></Period></MPD>"""


class _Resp:
    """The smallest thing `_fetch_manifest` reads: status_code, content, url, close."""

    def __init__(self, status=200, body="", url=MANIFEST_URL):
        self.status_code = status
        self.content = body.encode("utf-8")
        self.url = url
        # _cf_block reads response.headers on a 403; an empty mapping means the
        # edge did not name itself, which is the plain "expired" answer.
        self.headers = {}

    def close(self):
        pass


class _JobsStub:
    def item_subdir(self, item):
        return "sub"


class _DiskStub:
    def __init__(self, root):
        self.root = root

    def part_path(self, final_name, subdir=None):
        return self.root / f"{final_name}.part"


def _manifest_dl():
    return ws.SegmentDownloader(None, None, {})


def _fetch_dl(tmp_path):
    return ws.SegmentDownloader(_JobsStub(), _DiskStub(tmp_path), {})


# ---------------------------------------------------------------- the manifest


def test_control_a_healthy_manifest_is_asked_exactly_once(monkeypatch):
    """Control: the retry must not turn every working pull into three requests."""
    calls = []
    dl = _manifest_dl()

    def get(url, headers, proxies, allow_redirects=True):
        calls.append(url)
        return _Resp(body=DASH)

    dl._get = get
    loaded, expired = dl._fetch_manifest({"url": MANIFEST_URL}, MANIFEST_URL)
    assert expired is None, expired
    assert calls == [MANIFEST_URL], calls


def test_a_single_silence_on_the_manifest_no_longer_ends_the_item(monkeypatch):
    """The positive proof. One dead socket then a working one: the manifest loads.

    Before this change the first exception escaped `_fetch_manifest` entirely and
    the item died without the lane ever asking twice.
    """
    monkeypatch.setattr(ws, "SEGMENT_BACKOFF_S", 0)
    calls = []
    dl = _manifest_dl()

    def get(url, headers, proxies, allow_redirects=True):
        calls.append(url)
        if len(calls) == 1:
            raise requests.exceptions.ConnectionError("probe: connection aborted")
        return _Resp(body=DASH)

    dl._get = get
    loaded, expired = dl._fetch_manifest({"url": MANIFEST_URL}, MANIFEST_URL)
    assert expired is None, expired
    assert loaded[1] == DASH
    assert len(calls) == 2, calls


def test_a_refused_manifest_is_still_asked_once(monkeypatch):
    """The falsifier guard: a 404 is an ANSWER, not a silence.

    Retrying a refusal would turn one fact into three requests and — because the
    refresh path sits on top of this — could triple the request count for every
    dead link in the queue.
    """
    calls = []
    dl = _manifest_dl()

    def get(url, headers, proxies, allow_redirects=True):
        calls.append(url)
        return _Resp(status=404)

    dl._get = get
    with pytest.raises(ws.SegmentError) as raised:
        dl._fetch_manifest({"url": MANIFEST_URL}, MANIFEST_URL)
    assert "manifest http-404" in raised.value.code, raised.value.code
    assert calls == [MANIFEST_URL], calls


def test_a_403_on_the_manifest_still_answers_expired_not_retried():
    """The signing path already has its own one-shot refresh; the retry must not
    steal it and start hammering a token the origin already refused."""
    calls = []
    dl = _manifest_dl()

    def get(url, headers, proxies, allow_redirects=True):
        calls.append(url)
        return _Resp(status=403)

    dl._get = get
    loaded, expired = dl._fetch_manifest({"url": MANIFEST_URL}, MANIFEST_URL)
    assert expired == "expired", expired
    assert calls == [MANIFEST_URL], calls


def test_the_last_silence_is_the_one_that_is_raised(monkeypatch):
    """Three silences must cost three asks and then surface the transport error
    unchanged, so `segment_failure_name` still gets to name the layer."""
    monkeypatch.setattr(ws, "SEGMENT_BACKOFF_S", 0)
    calls = []
    dl = _manifest_dl()

    def get(url, headers, proxies, allow_redirects=True):
        calls.append(url)
        raise requests.exceptions.ReadTimeout("read timeout")

    dl._get = get
    with pytest.raises(requests.exceptions.ReadTimeout):
        dl._fetch_manifest({"url": MANIFEST_URL}, MANIFEST_URL)
    assert len(calls) == ws.MANIFEST_ATTEMPTS, calls


# ------------------------------------------------------------- the stage label


def test_a_death_before_any_segment_says_manifest_not_segment(tmp_path, monkeypatch):
    """The 36-row ambiguity, closed.

    `_get` dies on every call, so the thing that died is the FIRST request the
    lane makes — the manifest — and the code must say so. Before this the
    catch-all hardcoded "segment fetch:" over the whole block, so the only field
    that could distinguish the two was a guess and could not be falsified.
    """
    monkeypatch.setattr(ws, "SEGMENT_BACKOFF_S", 0)
    calls = []
    dl = _fetch_dl(tmp_path)

    def get(*args, **kwargs):
        calls.append(args[0] if args else kwargs.get("url"))
        raise requests.exceptions.ConnectionError("probe: dead")

    dl._get = get
    with pytest.raises(ws.SegmentError) as raised:
        dl.fetch({"itemId": "item-manifest-died", "finalName": "m1",
                  "url": MANIFEST_URL})
    assert raised.value.code.startswith("manifest fetch: ConnectionError:"), raised.value.code
    assert len(calls) == ws.MANIFEST_ATTEMPTS, calls


def test_a_death_after_the_manifest_still_says_segment(tmp_path, monkeypatch):
    """Control for the same arm: with the manifest delivered, the segment stage
    keeps the old word — nothing about the existing rows' wording moves."""
    monkeypatch.setattr(ws, "SEGMENT_BACKOFF_S", 0)
    dl = _fetch_dl(tmp_path)
    dl._get = lambda *args, **kwargs: _Resp(body=DASH)

    def dead_segment(*args, **kwargs):
        raise requests.exceptions.ConnectionError("probe: segment socket dead")

    dl._download_one = dead_segment
    with pytest.raises(ws.SegmentError) as raised:
        dl.fetch({"itemId": "item-segment-died", "finalName": "s1",
                  "url": MANIFEST_URL})
    assert raised.value.code.startswith("segment fetch: ConnectionError:"), raised.value.code


def test_a_segment_silence_is_asked_three_times(tmp_path, monkeypatch):
    """The measured defect, pinned: SEGMENT_ATTEMPTS=3 used to issue exactly one
    request for a transport death. Now it issues the budget."""
    monkeypatch.setattr(ws, "SEGMENT_BACKOFF_S", 0)
    calls = []
    dl = _fetch_dl(tmp_path)
    dl._get = lambda *args, **kwargs: _Resp(body=DASH)

    def dead_segment(*args, **kwargs):
        calls.append(1)
        raise requests.exceptions.ConnectionError("probe: segment socket dead")

    dl._download_one = dead_segment
    with pytest.raises(ws.SegmentError):
        dl.fetch({"itemId": "item-segment-retried", "finalName": "s2",
                  "url": MANIFEST_URL})
    assert len(calls) == ws.SEGMENT_ATTEMPTS, calls


def test_a_non_transport_bug_is_not_retried(tmp_path, monkeypatch):
    """The new arm catches Exception, so it must be gated: a ValueError is not a
    silence, and looping over it hides a real bug behind three identical asks.

    `fetch()`'s catch-all still renames whatever escapes — that is pre-existing
    behaviour and unchanged here — so what this test pins is the CALL COUNT.
    """
    monkeypatch.setattr(ws, "SEGMENT_BACKOFF_S", 0)
    calls = []
    dl = _fetch_dl(tmp_path)
    dl._get = lambda *args, **kwargs: _Resp(body=DASH)

    def bad_segment(*args, **kwargs):
        calls.append(1)
        raise ValueError("not a socket")

    dl._download_one = bad_segment
    with pytest.raises(ws.SegmentError) as raised:
        dl.fetch({"itemId": "item-segment-valueerror", "finalName": "s3",
                  "url": MANIFEST_URL})
    assert "ValueError: not a socket" in raised.value.code, raised.value.code
    assert len(calls) == 1, calls
