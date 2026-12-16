"""RT-CIRCUITDROP: a hop that dies mid-stream must not be charged to the origin.

Measured 2026-12-15T23:49:46Z on the live hub.db. Four widepipe pulls of
`cdn.gff.network/p/bFuoW...` were running 11.1, 15.1, 19.1 and 19.2 minutes and
holding 42.2 MB, 83.9 MB, 90.6 MB and 116.4 MB (the bytes survive in `attempts`,
not on the row — `_terminate_item` zeroes `bytesDone` with the `.part`), and all
four failed **in the same second** with a connection reset from the remote host.
Four independent streams, one instant, one host: the shared path went. Every one
of them was filed `hub-offline` — "the hub could not reach the origin" — and
`hub-offline` counts toward the three-fails lane demotion, so one hop-death
demoted the lane that carried it.

The texts below are verbatim from `items.errorCode`.
"""

import pytest

from hub.lane_memory import classify_lane_error
from hub.lanes.lane2_direct import _proxies_for
from hub.lanes.widepipe_segments import segment_failure_name
from hub.protocol import names_proxy_failure

# requests' wrappers both descend from IOError/Exception; the lane only reads
# the text and OSError-ness, so named stand-ins are honest test doubles.
class ConnectionAborted(OSError):
    pass


class ChunkedEncodingBroken(OSError):
    pass


ABORTED = ("('Connection aborted.', ConnectionResetError(10054, 'An existing "
           "connection was forcibly closed by the remote host', None, 10054, None))")
BROKEN = ("(\"Connection broken: ConnectionResetError(10054, 'An existing connection "
          "was forcibly closed by the remote host', None, 10054, None)\", "
          "ConnectionResetError(10054, 'An existing connection was forcibly closed by "
          "the remote host', None, 10054, None))")
SOCKS_TIMEOUT = ("segment fetch: ConnectionError: SOCKSHTTPSConnectionPool("
                 "host='cache-slc-fbs-01.gff.network', port=443): Read timed out.")

PROXIED = {"itemId": "item-live", "url": "https://cdn.gff.network/p/bFuoWMoSsJ7WMfWHUu",
           "proxy": "socks5h://127.0.0.1:9055"}
CLEARNET = {"itemId": "item-home", "url": "https://cdn.gff.network/p/bFuoWMoSsJ7WMfWHUu"}


@pytest.fixture
def no_hidden_pull(monkeypatch):
    """Determinism: the hub-wide env fallback must not decide a clearnet case."""
    monkeypatch.delenv("ABL_HUB_HIDDEN_PULL", raising=False)
    monkeypatch.delenv("ABL_HUB_SOCKS_PROXY", raising=False)
    return True


def test_control_the_proxied_shape_proxies_is_already_true(no_hidden_pull):
    assert _proxies_for(PROXIED) == {"http": "socks5h://127.0.0.1:9055",
                                     "https": "socks5h://127.0.0.1:9055"}
    assert _proxies_for(CLEARNET) is None


def test_control_a_named_socks_failure_never_needed_the_new_gate():
    """RT-PROXYDOWN's arm is untouched: the hop names itself in these texts."""
    assert names_proxy_failure(SOCKS_TIMEOUT) is True
    assert names_proxy_failure(ConnectionAborted(SOCKS_TIMEOUT)) is True
    assert segment_failure_name(ConnectionAborted(SOCKS_TIMEOUT), CLEARNET) == "proxy-down"


def test_control_a_reset_on_the_home_line_stays_the_origins_fault(no_hidden_pull):
    """Nothing is invented for clearnet: the same words mean the origin reset."""
    assert names_proxy_failure(ABORTED) is False
    assert segment_failure_name(ConnectionAborted(ABORTED), CLEARNET) == "hub-offline"
    assert segment_failure_name(ChunkedEncodingBroken(BROKEN), CLEARNET) == "hub-offline"


def test_a_reset_mid_stream_on_a_proxied_pull_is_the_hop(no_hidden_pull):
    """The four live rows, as the lane must name them now."""
    for text, cls in ((ABORTED, ConnectionAborted), (BROKEN, ChunkedEncodingBroken)):
        verdict = segment_failure_name(cls(text), PROXIED)
        assert verdict == "proxy-down", (text[:40], verdict)
    # And without the new kwarg the pre-existing answer is preserved exactly.
    assert segment_failure_name(ConnectionAborted(ABORTED), None) == "hub-offline"


def test_a_resolver_failure_is_not_renamed_by_the_new_gate(no_hidden_pull):
    """The safe direction holds with proxied=True: a host that never resolved
    is not a dead hop, even when a proxy was configured for it."""
    text = "[Errno 11004] getaddrinfo failed: 'proxy.gff.network'"
    assert names_proxy_failure(text, proxied=True) is False
    assert segment_failure_name(OSError(text), PROXIED) == "hub-offline"


def test_the_lane_ledger_stops_charging_the_lane_for_a_dead_hop(no_hidden_pull):
    """The demotion path reads the CODE, and the code names no proxy at all."""
    code = f"segment fetch: ConnectionError: {ABORTED}"
    assert classify_lane_error(code) == "internal"          # what it charged before
    assert classify_lane_error(code, error_class="proxy-down") == "unavailable"
    # A dead signed link still wins the ordering, class or no class.
    assert classify_lane_error("segment fetch: http-410 gone", error_class="proxy-down") \
        == "unavailable"


def test_an_engine_fault_is_still_the_engines(no_hidden_pull):
    assert segment_failure_name(ValueError("manifest has no video track"), PROXIED) \
        == "engine-failed"


# RT-NAMETIMEOUT: a hop also dies by STALL, not only by reset, and a stall often
# arrives with no message at all. On the live table item-e59903f7... carried the
# bare code "ReadTimeout" as hub-offline ("the hub could not reach the origin")
# while three widepipe rows that stalled on the same CDN family inside the same
# window were filed proxy-down - one event, two words, two doors, and the two
# words mean opposite things for whether Tor or the link is the suspect.

from hub.lanes.lane2_direct import _error_note, _named_error  # noqa: E402


class ReadTimeoutNoMessage(OSError):
    """requests' ReadTimeout built from a bare socket timeout: class, no message."""


def test_a_messageless_timeout_on_a_named_hop_is_the_hop():
    assert names_proxy_failure(ReadTimeoutNoMessage(), proxied=True) is True


def test_a_messageless_timeout_on_the_home_line_is_not_the_hop():
    """The gate still holds: a stall at home is nobody's circuit."""
    assert names_proxy_failure(ReadTimeoutNoMessage(), proxied=False) is False


def test_a_read_stall_with_a_full_pool_message_is_still_the_hop():
    """The widepipe shape that already worked keeps working, word for word."""
    assert names_proxy_failure(SOCKS_TIMEOUT, proxied=False) is True


def test_a_plain_read_timeout_word_needs_the_gate():
    code = "ReadTimeout: HTTPSConnectionPool(host='cdn.gff.network', port=443): Read timed out."
    assert names_proxy_failure(code, proxied=False) is False
    assert names_proxy_failure(code, proxied=True) is True


def test_a_url_only_message_keeps_its_host_instead_of_vanishing():
    """The other half of the same row: urllib3 stringifies ReadTimeoutError as the
    URL, and stripping URLs wholesale left the note empty - so the row lost the
    host in the same breath it lost the words."""
    note = _error_note(ReadTimeoutNoMessage("https://cdn.gff.network/p/bFuoWM?token=abc"))
    assert note == "cdn.gff.network", note
    named = _named_error(ReadTimeoutNoMessage("https://cdn.gff.network/p/bFuoWM?token=abc"))
    assert named == "ReadTimeoutNoMessage: cdn.gff.network", named


def test_query_tokens_still_never_reach_the_row():
    """Control for the line above: collapsing to the host must not smuggle the
    minted query along, which is the reason URLs were stripped at all."""
    note = _error_note(ReadTimeoutNoMessage("https://cdn.gff.network/p/x?sig=deadbeef&x=2"))
    assert "deadbeef" not in note and "sig" not in note, note
    assert note == "cdn.gff.network", note
