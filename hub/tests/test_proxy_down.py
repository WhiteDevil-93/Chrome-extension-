"""RT-PROXYDOWN: a dead Tor exit was filed as "the hub could not reach the origin".

Measured on the live `hub/hub.db`: the failure that ended the last 336 MB pull read

    errorClass = engine-failed
    errorCode  = segment fetch: ConnectionError: SOCKSHTTPSConnectionPool(
                 host='cache-slc-fbs-13.gff.network', port=443): Max retries
                 exceeded ... Failed to establish a new connection:
                 0x01: General SOCKS server failure

and six of its siblings on the same minute read `hub-offline/ConnectionError` —
seven rows naming no exit at all. `hub-offline` means "the hub could not reach
the origin", which sends the operator to the URL; a SOCKS failure sends them to
Tor. Since the hub pulls hidden (`hidden_pull` on, `direct_fallback` off, so
there is no home line to fall back to), "the origin is unreachable" is the wrong
sentence most of the time on this machine.

The class lives in `protocol.py`, next to the 4xx map, for the reason RT-4XX
recorded: each media lane had grown its own classifier and they had already
drifted once. The hints are phrasings rather than the word "proxy", because the
same string carries the hostname — `proxy.gff.network` failing to resolve is not
a dead exit. The lane ledger reads a proxy failure as `unavailable` (the exit
died, not the lane), which is the same treatment a dead signed link already gets.
"""

import pytest
import requests

from hub import lane_memory
from hub.lanes import lane2_direct, widepipe_segments
from hub.protocol import ErrorClass, names_proxy_failure

# Verbatim shape from the live row quoted in the module docstring.
LIVE_SOCKS = ("SOCKSHTTPSConnectionPool(host='cache-slc-fbs-13.gff.network', "
              "port=443): Max retries exceeded with url: /p/tok.mp4 (Caused by "
              "NewConnectionError('<urllib3.connection.HTTPSConnection object at "
              "0x000001F2>'): Failed to establish a new connection: 0x01: General "
              "SOCKS server failure')")
RESOLVER = ("HTTPSConnectionPool(host='proxy.gff.network'): Max retries exceeded "
            "with url: /a.mp4 (Caused by NewConnectionError(...): Failed to "
            "establish a new connection: [Errno 11004] getaddrinfo failed)")


def _enqueue(tmp_hub, item_id, **fields):
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    return item_id


def _park_the_pool(tmp_hub):
    tmp_hub.app.state.worker_stop.set()


class _JobsStub:
    """`SegmentDownloader.fetch` only asks its jobs handle for the item subdir."""

    def item_subdir(self, item):
        return None


class _DiskStub:
    """`part_path(finalName, subdir)` has to land in a real directory, because
    `fetch` creates its segment scratch dir beside the part."""

    def __init__(self, root):
        self.root = root

    def part_path(self, finalName, subdir=None):
        return self.root / f"{finalName}.part"


def _segment_downloader(tmp_path):
    return widepipe_segments.SegmentDownloader(_JobsStub(), _DiskStub(tmp_path), {})


# ------------------------------------------------------------------ the detector


def test_the_new_class_exists_and_is_the_word_the_operator_needs():
    """Control: the enum member is the string that reaches the row, the console
    card mix and `hub status` — one word, not a code."""
    assert ErrorClass.PROXY_DOWN.value == "proxy-down"


@pytest.mark.parametrize("text,expect", [
    (LIVE_SOCKS, True),
    ("ProxyError: HTTPSConnectionPool(...): Max retries exceeded "
     "(Caused by ProxyError('Cannot connect to proxy.'))", True),
    ("Tunnel connection failed: 502 Bad Gateway", True),
    ("Not supported proxy scheme socks9", True),
    ("Current proxy refused the connect", True),
    (RESOLVER, False),
    ("ConnectionResetError(10054, 'An existing connection was forcibly reset')", False),
    ("", False),
    (None, False),
])
def test_the_detector_names_the_hop_from_the_words_it_sees(text, expect):
    assert names_proxy_failure(text) is expect


def test_a_host_called_proxy_that_could_not_resolve_is_not_blamed_on_the_exit():
    """The falsifier for the hint set. The error text embeds the hostname, so a
    hint as broad as the word "proxy" would rename an origin failure to proxy-down
    and send the operator to restart Tor while the URL is what changed."""
    assert "proxy" in RESOLVER.lower()
    assert names_proxy_failure(RESOLVER) is False


def test_an_exception_with_no_message_is_still_answered():
    """str() of some PySocks failures is empty; the class name is the fallback,
    and an empty answer must not raise inside a lane's except block."""
    assert names_proxy_failure(requests.exceptions.ConnectionError()) is False
    assert names_proxy_failure(requests.exceptions.ConnectionError(LIVE_SOCKS)) is True


# ------------------------------------------------------------------------ ledger


def test_a_proxy_failure_is_not_evidence_against_the_lane():
    assert lane_memory.classify_lane_error(
        "segment fetch: ConnectionError: SOCKSHTTPSConnectionPool(...)") == "unavailable"
    assert lane_memory.classify_lane_error("proxy-down") == "unavailable"


def test_a_wall_on_a_host_named_proxy_is_still_read_as_a_wall():
    """Ordering guard: the proxy arm sits beside the hub-offline arm, not first,
    so a 403 that happens to name a proxy host stays `blocked`."""
    assert lane_memory.classify_lane_error(
        "segment http-403: https://proxy.gff.network/a.mp4") == "blocked"


# --------------------------------------------------------------------------- lanes


def test_the_plain_lane_files_a_dead_exit_as_proxy_down(tmp_hub, monkeypatch):
    """End to end through the worker: the item row says proxy-down, so the Failed
    card, `hub status` and the lane ledger all get the same word."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-socks-died")
    monkeypatch.setattr(lane2_direct, "_confined_get",
                        lambda *args, **kwargs: (_ for _ in ()).throw(
                            requests.exceptions.ConnectionError(LIVE_SOCKS)))
    tmp_hub.app.state.process_item({"itemId": item_id,
                                    "url": "https://cdn.test/item-socks-died.mp4"})
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "failed", row
    assert row["errorClass"] == "proxy-down", row
    # RT-STREAMPROXY: the code stopped being a bare class name so a later reader
    # can re-derive the verdict from the row. The class is still the first token;
    # what follows is the message that names WHICH pool died. Pin both halves —
    # `startswith` alone would pass a code that dropped the message again.
    assert row["errorCode"].startswith("ConnectionError: "), row
    assert "cache-slc-fbs-13.gff.network" in row["errorCode"], row
    assert "Max retries exceeded" in row["errorCode"], row


def test_the_plain_lane_still_files_an_origin_failure_as_hub_offline(tmp_hub, monkeypatch):
    """Control for the arm above: the same site, a non-proxy message, the old word."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-origin-dead")
    monkeypatch.setattr(lane2_direct, "_confined_get",
                        lambda *args, **kwargs: (_ for _ in ()).throw(
                            requests.exceptions.ConnectionError(RESOLVER)))
    tmp_hub.app.state.process_item({"itemId": item_id,
                                    "url": "https://cdn.test/item-origin-dead.mp4"})
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "failed", row
    assert row["errorClass"] == "hub-offline", row


def test_the_hop_that_gave_up_last_gets_the_word(tmp_hub, monkeypatch):
    """Two hops, two different deaths. The exit refuses the SOCKS connect, so the
    home line gets its turn (the hop plan is patched: with hidden pull on it
    would not run at all) and the name does not even resolve. The row blames the
    layer that was still standing between the hub and the origin — the URL, not
    Tor — which is the whole point of renaming the other case."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-both-hops")
    monkeypatch.setattr(lane2_direct, "_proxies_for",
                        lambda item: {"http": "socks5h://127.0.0.1:9055",
                                      "https": "socks5h://127.0.0.1:9055"})
    monkeypatch.setattr(lane2_direct, "_attempts_for",
                        lambda proxies, url, **kwargs: [(proxies, False), (None, True)])
    deaths = iter([requests.exceptions.ConnectionError(LIVE_SOCKS),
                   requests.exceptions.ConnectionError(RESOLVER)])
    monkeypatch.setattr(lane2_direct, "_confined_get",
                        lambda *args, **kwargs: (_ for _ in ()).throw(next(deaths)))
    tmp_hub.app.state.process_item({"itemId": item_id,
                                    "url": "https://cdn.test/item-both-hops.mp4"})
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "failed", row
    assert row["errorClass"] == "hub-offline", row


def test_no_hop_at_all_still_answers_with_the_plain_word(tmp_hub, monkeypatch):
    """Control for the `resp is None` arm. With no hop planned there is no
    exception to read, so the arm must fall back to the old word and name the
    absence, not invent a proxy."""
    _park_the_pool(tmp_hub)
    item_id = _enqueue(tmp_hub, "item-no-hops")
    monkeypatch.setattr(lane2_direct, "_attempts_for",
                        lambda proxies, url, **kwargs: [])
    tmp_hub.app.state.process_item({"itemId": item_id,
                                    "url": "https://cdn.test/item-no-hops.mp4"})
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "failed", row
    assert row["errorClass"] == "hub-offline", row
    assert row["errorCode"] == "no-response", row


def test_the_segment_lane_names_the_tunnel_before_calling_it_a_transport_error(tmp_path, monkeypatch):
    """Ordering is the whole fix here: a dead SOCKS tunnel IS a transport error,
    so whichever arm is tested first decides the word the operator reads."""
    monkeypatch.setattr(widepipe_segments, "SEGMENT_BACKOFF_S", 0)  # RT-TRANSPORTRETRY: retried now
    downloader = _segment_downloader(tmp_path)

    def dead_get(*args, **kwargs):
        raise requests.exceptions.ConnectionError(LIVE_SOCKS)

    downloader._get = dead_get
    with pytest.raises(widepipe_segments.SegmentError) as raised:
        downloader.fetch({"itemId": "item-seg", "finalName": "seg-a",
                          "url": "https://cdn.test/a.mpd"})
    assert raised.value.error == "proxy-down", raised.value
    # RT-TRANSPORTRETRY: the prefix moved, the class did not. Every `_get` dies
    # here, so the request that actually died is the lane's FIRST one — the
    # manifest — and "segment fetch:" was the guess the new prefix removes. The
    # ledger word is read from the exception wording after the prefix, which is
    # why `proxy-down` is unchanged and the demotion gate does not move.
    assert raised.value.code.startswith("manifest fetch: ConnectionError:")


def test_the_segment_lane_still_calls_a_plain_socket_a_transport_error(tmp_path, monkeypatch):
    """Control for the same arm: no proxy wording, so hub-offline still answers."""
    monkeypatch.setattr(widepipe_segments, "SEGMENT_BACKOFF_S", 0)  # RT-TRANSPORTRETRY: retried now
    downloader = _segment_downloader(tmp_path)

    def reset_get(*args, **kwargs):
        raise requests.exceptions.ConnectionError(RESOLVER)

    downloader._get = reset_get
    with pytest.raises(widepipe_segments.SegmentError) as raised:
        downloader.fetch({"itemId": "item-seg-2", "finalName": "seg-b",
                          "url": "https://cdn.test/a.mpd"})
    assert raised.value.error == "hub-offline", raised.value
    assert not (tmp_path / ".item-seg-2-segments").exists(), (
        "the scratch dir must not survive a failed fetch")


def test_a_messageless_read_stall_on_a_proxied_pull_is_the_hop(tmp_hub, monkeypatch):
    """RT-NAMETIMEOUT, end to end: the stall that arrives with nothing to say.

    item-e59903f7... on the live table read `hub-offline` / errorCode
    "ReadTimeout" - the door that says put Tor or the hub back up - while three
    widepipe rows that stalled on the same CDN family in the same window read
    `proxy-down`, because their code happened to contain the word "socks". The
    exception reached the lane with an empty message, and the hint lists could
    only read messages, so the emptiest transport failure was the one the
    RT-CIRCUITDROP gate could not see. The home-line half of the same rule is
    pinned in tests/test_circuitdrop.py, where the hidden-pull env is cleared.
    """
    _park_the_pool(tmp_hub)
    # Production shape: hidden_pull on and no direct fallback, so the proxied hop
    # is the only hop. My first version of this test omitted both and the lane
    # answered hub-offline for a real reason - with a direct fallback allowed the
    # post-loop verdict reads the LAST attempt's proxy (None on the direct hop),
    # so a hop that died first can still be named by what the home line did after
    # it. That asymmetry is recorded here rather than papered over.
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "1")
    monkeypatch.delenv("ABL_HUB_DIRECT_FALLBACK", raising=False)
    stall = requests.exceptions.ReadTimeout()
    assert str(stall) == "", "the whole point of the row: no message to read"
    monkeypatch.setattr(lane2_direct, "_confined_get",
                        lambda *args, **kwargs: (_ for _ in ()).throw(stall))
    item_id = _enqueue(tmp_hub, "item-stall-hop", proxy="socks5h://127.0.0.1:9055")
    tmp_hub.app.state.process_item({"itemId": item_id})
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "failed", row
    assert row["errorClass"] == "proxy-down", row
    assert row["errorCode"].startswith("ReadTimeout"), row
    # A hop death must not be charged to the lane, which is the whole reason the
    # word matters: hub-offline reads internal and demotes, proxy-down reads
    # unavailable and does not.
    assert lane_memory.classify_lane_error(row["errorCode"], row["errorClass"]) == "unavailable", row
