"""RT-SEGMENT: a segment whose connection breaks mid-body keeps its bytes and resumes.

Measured 2026-12-14 on the live hub: the entire Failed card was widepipe segment
fetches dying through SOCKS — `engine-failed` beside
`segment fetch: ChunkedEncodingError: ('Connection broken: IncompleteRead(1408241
bytes read, 685327 more expected)')`, plus SSLError and ConnectionError siblings
on the same host family. Two wrongs in one label: this machine has
`config.widepipe.enabled=false`, so there was no engine to fail; and the 1.4 MB
that did arrive was deleted by the attempt's `finally`, so each of the three
attempts started again at zero and ran into the same exit.

Control-first as usual: the old exact-Range behaviour is pinned before any of the
new resume behaviour is believed.
"""

import pytest
import requests

from hub.lanes.widepipe_segments import (
    SegmentDownloader,
    SegmentError,
    _is_transport_error,
    _range_owed_more,
)


class Resp:
    """The smallest thing _download_one reads off a response."""

    def __init__(self, status_code=206, chunks=(b"x" * 10,), headers=None, boom=None):
        self.status_code = status_code
        self._chunks = list(chunks)
        self.headers = dict(headers or {})
        self._boom = boom
        self.closed = 0

    def iter_content(self, size):
        for chunk in self._chunks:
            yield chunk
        if self._boom is not None:
            raise self._boom

    def close(self):
        self.closed += 1


def _dl(monkeypatch, response):
    seen = {}

    def fake_get(url, headers, proxies):
        seen["headers"] = dict(headers)
        return response

    downloader = SegmentDownloader(None, None, {})
    monkeypatch.setattr(downloader, "_get", fake_get)
    return downloader, seen


def test_control_no_partial_still_asks_for_the_exact_span(tmp_path, monkeypatch):
    downloader, seen = _dl(monkeypatch, Resp(206, [b"x" * 100]))
    path = tmp_path / "seg.bin"
    assert downloader._download_one("https://cdn.example/v/s.bin", path, {}, None,
                                    (0, 99)) == 100
    assert seen["headers"]["Range"] == "bytes=0-99"
    assert path.read_bytes() == b"x" * 100
    assert not (tmp_path / "seg.bin.part").exists()


def test_a_surviving_partial_is_resumed_from_the_disk_not_from_zero(tmp_path, monkeypatch):
    """The whole point: 40 bytes already on disk must cost 60 more, not 100."""
    part = tmp_path / "seg.bin.part"
    part.write_bytes(b"y" * 40)
    downloader, seen = _dl(monkeypatch, Resp(206, [b"z" * 60]))
    path = tmp_path / "seg.bin"
    total = downloader._download_one("https://cdn.example/v/s.bin", path, {}, None,
                                     (0, 99))
    assert seen["headers"]["Range"] == "bytes=40-99", seen["headers"]
    assert total == 100, total
    assert path.read_bytes() == b"y" * 40 + b"z" * 60


def test_a_mid_body_break_keeps_the_bytes_it_already_wrote(tmp_path, monkeypatch):
    """The bug that made three attempts into one long failure: the finally used to
    unlink the .part of the attempt that broke."""
    boom = requests.exceptions.ChunkedEncodingError("Connection broken: IncompleteRead")
    downloader, _ = _dl(monkeypatch, Resp(206, [b"a" * 10, b"b" * 10], boom=boom))
    path = tmp_path / "seg.bin"
    with pytest.raises(requests.exceptions.ChunkedEncodingError):
        downloader._download_one("https://cdn.example/v/s.bin", path, {}, None, (0, 99))
    assert not path.exists()
    part = tmp_path / "seg.bin.part"
    assert part.exists(), "the partial was thrown away again"
    assert part.stat().st_size == 20
    # And the next attempt reads on from there rather than from the top.
    downloader2, seen2 = _dl(monkeypatch, Resp(206, [b"c" * 80]))
    assert downloader2._download_one("https://cdn.example/v/s.bin", path, {}, None,
                                     (0, 99)) == 100
    assert seen2["headers"]["Range"] == "bytes=20-99"
    assert path.read_bytes() == b"a" * 10 + b"b" * 10 + b"c" * 80


@pytest.mark.parametrize("status_code", [403, 404, 429])
def test_a_refusal_keeps_no_partial(tmp_path, monkeypatch, status_code):
    """A 403/404/429 answered before any byte arrived; keeping a zero-length
    partial would only make the next attempt ask for a Range of nothing."""
    downloader, _ = _dl(monkeypatch, Resp(status_code, []))
    path = tmp_path / "seg.bin"
    with pytest.raises(SegmentError):
        downloader._download_one("https://cdn.example/v/s.bin", path, {}, None, (0, 99))
    assert not (tmp_path / "seg.bin.part").exists()


def test_a_short_206_inside_the_object_is_named_not_concatenated_short(tmp_path, monkeypatch):
    """The silent version of this produces a playable-looking file with a hole."""
    downloader, _ = _dl(monkeypatch, Resp(206, [b"x" * 10],
                                         headers={"Content-Range": "bytes 0-99/500000"}))
    path = tmp_path / "seg.bin"
    with pytest.raises(SegmentError) as caught:
        downloader._download_one("https://cdn.example/v/s.bin", path, {}, None, (0, 99))
    assert caught.value.error == "segment-short-read", caught.value.error
    assert (tmp_path / "seg.bin.part").stat().st_size == 10


def test_a_short_last_segment_that_runs_past_eof_is_fine(tmp_path, monkeypatch):
    """The Range in a manifest commonly overshoots the end on the last segment;
    refusing that would fail downloads that complete today."""
    downloader, _ = _dl(monkeypatch, Resp(206, [b"x" * 50],
                                         headers={"Content-Range": "bytes 0-99/50"}))
    path = tmp_path / "seg.bin"
    assert downloader._download_one("https://cdn.example/v/s.bin", path, {}, None,
                                    (0, 99)) == 50
    assert path.read_bytes() == b"x" * 50


def test_a_response_that_declares_nothing_behaves_exactly_as_before(tmp_path, monkeypatch):
    downloader, _ = _dl(monkeypatch, Resp(206, [b"x" * 10]))
    path = tmp_path / "seg.bin"
    assert downloader._download_one("https://cdn.example/v/s.bin", path, {}, None,
                                    (0, 99)) == 10


def test_the_transport_predicate_names_the_live_codes():
    """The 15 live rows were ChunkedEncodingError, SSLError and ConnectionError;
    a socket that died is hub-offline, not the engine failing."""
    for live in (requests.exceptions.ChunkedEncodingError("x"),
                 requests.exceptions.SSLError("x"),
                 requests.exceptions.ConnectionError("x"),
                 requests.exceptions.ReadTimeout("x"),
                 ConnectionResetError("x"),
                 OSError("x")):
        assert _is_transport_error(live), type(live).__name__

    class ProtocolError(Exception):   # urllib3's, which is not an OSError
        pass

    class SomethingElse(Exception):
        pass

    assert _is_transport_error(ProtocolError("x"))
    assert not _is_transport_error(SomethingElse("x"))
    assert not _is_transport_error(SegmentError("cf-block", "403"))


def test_range_owed_more_reads_the_header_and_lets_ambiguity_pass():
    class R:
        def __init__(self, headers):
            self.headers = headers

    assert _range_owed_more(R({"Content-Range": "bytes 40-99/500000"}), (0, 99), 60)
    assert not _range_owed_more(R({"Content-Range": "bytes 40-99/70"}), (0, 99), 30)
    assert not _range_owed_more(R({}), (0, 99), 60)
    assert not _range_owed_more(R({"Content-Range": "bytes 0-99/*"}), (0, 99), 60)

    class NoHeaders:
        pass

    assert not _range_owed_more(NoHeaders(), (0, 99), 60)
