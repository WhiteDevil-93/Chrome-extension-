"""RT-STREAMPROXY — the plain lane must say what died, and may blame the hop.

Two faults, one shape. (1) lane2 stored `type(e).__name__` and threw the message
away, while the segment lane has kept its message for months: measured on the
live db 2026-12-16, `attempts` held 5 rows classed proxy-down and every one was
lane='widepipe'; lane='server-safe' had 617 items and zero proxy-down. (2) The
body-phase arm hard-coded `hub-offline`, so a circuit that died mid-download was
charged to the hub, and `hub-offline` counts toward lane demotion.

Control first: the unproxied case is the one that must not move.
"""

import requests

from hub import lane_memory, protocol
from hub.lanes import lane2_direct


RESET_TEXT = ("('Connection aborted.', ConnectionResetError(10054, 'An existing "
              "connection was forcibly closed by the remote host'))")


# ---- control: the home line is unchanged -----------------------------------

def test_a_cut_stream_on_the_home_line_still_blames_the_hub(
        tmp_hub, pair_token, monkeypatch):
    """CONTROL. Same cut, no hop: the origin reset the socket, so hub-offline
    and the `stream-broken` prefix are both still correct."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    monkeypatch.setattr(lane2_direct, "LANE2_STREAM_BACKOFF_S", 0)

    class FakeResp:
        status_code = 200

        def __init__(self):
            self.headers = {"Content-Type": "video/mp4"}

        def iter_content(self, chunk_size=1):
            yield b"a" * 512
            raise requests.exceptions.ConnectionError(RESET_TEXT)

        def close(self):
            pass

    monkeypatch.setattr(lane2_direct, "_confined_get",
                        lambda *a, **k: FakeResp())
    _enqueue(tmp_hub, proxy=None)
    lane = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk,
                                                tmp_hub.telemetry),
                       tmp_hub.telemetry)

    result = lane.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result["error"] == "hub-offline"
    assert result["code"].startswith("stream-broken:")
    # The message is the new part: the class name alone was the whole record.
    assert "10054" in result["code"]


def test_an_unproxied_cut_still_reads_as_a_wall_in_the_ledger():
    """The `stream-broken` literal is in lane_memory.BLOCKED_HINTS and that arm
    runs before the error_class widening — so the unproxied verdict is
    untouched, exactly as before this change."""
    assert lane_memory.classify_lane_error(
        "stream-broken:ConnectionResetError: [WinError 10054] ... after 3 attempt(s)"
    ) == "blocked"


# ---- the change itself -----------------------------------------------------

def test_a_cut_stream_on_a_named_hop_blames_the_hop(tmp_hub, pair_token, monkeypatch):
    """The same exception, one hop under it: the row must stop saying the hub
    could not reach the origin."""
    from hub.jobs import JobManager
    from hub.lanes import Lane2Direct

    monkeypatch.setattr(lane2_direct, "LANE2_STREAM_BACKOFF_S", 0)

    class FakeResp:
        status_code = 200

        def __init__(self):
            self.headers = {"Content-Type": "video/mp4"}

        def iter_content(self, chunk_size=1):
            yield b"a" * 512
            raise requests.exceptions.ConnectionError(RESET_TEXT)

        def close(self):
            pass

    monkeypatch.setattr(lane2_direct, "_confined_get",
                        lambda *a, **k: FakeResp())
    _enqueue(tmp_hub, proxy="socks5h://127.0.0.1:9")
    lane = Lane2Direct(tmp_hub.disk, JobManager(tmp_hub.db, tmp_hub.disk,
                                                tmp_hub.telemetry),
                       tmp_hub.telemetry)

    result = lane.fetch_item(tmp_hub.db.get_item("item-lane2"))

    assert result["error"] == "proxy-down"
    assert result["code"].startswith("proxy-down:")
    # The parts every later reader needs: which class, which winsock number,
    # which words protocol.MIDSTREAM_RESET_HINTS looks for, and how many tries.
    assert "ConnectionResetError" in result["code"]
    assert "10054" in result["code"]
    assert "Connection aborted" in result["code"]
    assert result["code"].endswith("after 3 attempt(s)")
    assert "stream-broken" not in result["code"]


def test_the_proxied_code_convicts_without_being_told_its_class():
    """The code is self-sufficient. app.py's degraded-retry site classifies from
    the code alone (no error_class), so a hop death has to be readable there
    too — 'proxy-down' spelled into the string is what does it."""
    code = ("proxy-down:ConnectionResetError: [WinError 10054] An existing "
            "connection was forcibly closed by the remote host after 2 attempt(s)")
    assert lane_memory.classify_lane_error(code) == "unavailable"
    assert lane_memory.classify_lane_error(code, error_class="proxy-down") == "unavailable"


def test_the_stored_code_can_be_re_litigated():
    """Everything the verdict was computed from survives into the row, so a
    later reader can re-run names_proxy_failure on the stored text instead of
    trusting the class it was filed under."""
    exc = requests.exceptions.ConnectionError(RESET_TEXT)
    code = lane2_direct._named_error(exc)
    assert protocol.names_proxy_failure(code, proxied=True) is True
    assert protocol.names_proxy_failure(code, proxied=False) is False


def test_error_note_is_one_bounded_line_without_the_link():
    """requests puts the pool string and sometimes the URL into str(e). A signed
    link in the code would print the minted token in every console row."""
    long_url = "https://cdn.gff.network/p/abcdefghij?token=" + "T" * 400
    note = lane2_direct._error_note(
        RuntimeError(f"  failed\n while reading {long_url}   here "))
    assert "\n" not in note and "  " not in note
    assert "http" not in note
    assert len(note) <= lane2_direct._ERROR_NOTE_MAX
    assert note.endswith("here")


def test_named_error_falls_back_to_the_bare_class():
    """An exception with nothing to say must not leave a dangling colon."""
    assert lane2_direct._named_error(RuntimeError()) == "RuntimeError"
    assert lane2_direct._named_error(RuntimeError("boom")).startswith("RuntimeError: ")


def test_a_cut_note_says_it_was_cut_rather_than_stopping_there():
    note = lane2_direct._error_note(RuntimeError("x" * 300))
    assert len(note) == lane2_direct._ERROR_NOTE_MAX
    assert note.endswith("...")


def test_the_bound_keeps_the_words_the_verdict_reads():
    """The bound has to leave the diagnostic tokens in, or the row cannot be
    re-read by names_proxy_failure later. Measured on the real message shape:
    the class name and the winsock number survive; the phrase that merely
    restates ConnectionResetError is the one that falls off the end."""
    low = lane2_direct._named_error(
        requests.exceptions.ConnectionError(RESET_TEXT)).lower()
    assert "connectionreseterror" in low and "connection aborted" in low
    assert "10054" in low
    assert "forcibly closed by the remote host" not in low
    assert protocol.names_proxy_failure(low, proxied=True) is True


def _enqueue(tmp_hub, proxy=None):
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": "item-lane2", "url": "https://cdn.example.invalid/x.mp4",
            "namingHint": "test-video", "laneTag": "server-safe", "priority": 50}
    if proxy:
        item["proxy"] = proxy
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-lane2", "items": [item],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200, r.text
