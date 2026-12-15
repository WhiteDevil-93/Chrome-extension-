"""RT-WIDEPIPE-SOCKS: the hub spawned the widepipe engine with no proxy at all.

Found while writing the egress audit, and it corrected the audit's own claim. The
lane's RT-ROUTE comment says "`widepipe_segments.py` has zero proxy references, so
the segment fetcher and the engine both open their own sockets and, under hidden
pull, that is the home line by default" (lane3_widepipe.py, the `route="engine"`
stamp). The first half is stale: `widepipe_segments.py` imports `_proxies_for` and
passes `proxies=` to `requests.get` (widepipe_segments.py:387-393), so the segment
bytes WERE proxied. The second half is the real one, and it was the hub's own doing:
`fetch_item` built the child's environment with `WIDEPIPE_ENABLE_LIVE_PATH`,
`WIDEPIPE_EXECUTE` and `WIDEPIPE_ALLOW_DEV_TARGETS` and never set the variable
widepipe reads — `PROXY_VAR = "WIDEPIPE_SOCKS_PROXY"`
(widepipe/widepipe/_socks.py:34).

Two consequences, both from widepipe's own `resolve_route` rules: rule 4 — a
clearnet host with no route goes `direct`, i.e. the home line while the hub says
`(hidden)`; rule 3 — "an `.onion` destination with no usable route is a named
refusal", so under the operator's dark-web rule the DRM lane could not fetch an
`.onion` manifest at all. Measured against the live corpus at the time: 15 rows
stamped `engine` holding 1,322,697,054 bytes, against 8 rows stamped
`socks5h://127.0.0.1:9055` holding 991,017.

The value is the shape widepipe already parses (`SOCKS5_SCHEMES` = socks5, socks5h,
socks) and the shape the hub already stores in `items.route`, because it comes from
the same `_proxies_for` the plain lane uses — so item proxies, the `.onion` floor and
`ABL_HUB_HIDDEN_PULL` all apply to the child without a second rule to drift.
"""

import pytest

from hub.lanes.lane3_widepipe import widepipe_env

CLEARNET = "https://cdn.gff.network/p/abc123.mp4"
ONION = "http://bangbt3uzcsoij4ekkfcpojypmjipnrspgoa5nxgn36cj4vuoosrrvqd.onion/stream.m3u8"


@pytest.fixture(autouse=True)
def _clean_hub_env(monkeypatch):
    """`_proxies_for` reads the process environment, so the tests own it."""
    for name in ("ABL_HUB_SOCKS_PROXY", "ABL_HUB_HIDDEN_PULL"):
        monkeypatch.delenv(name, raising=False)


# ---------------------------------------------------------------- controls first


def test_control_no_exit_configured_changes_nothing():
    """Nothing configured means the child behaves exactly as it did before this
    change — the helper must not invent a proxy for a clearnet host on a hub that
    never promised an exit."""
    env = {"WIDEPIPE_EXECUTE": "1"}
    assert widepipe_env(env, {"itemId": "a", "url": CLEARNET}) == {
        "WIDEPIPE_EXECUTE": "1"}


def test_an_operator_exported_value_is_never_overwritten():
    env = {"WIDEPIPE_SOCKS_PROXY": "socks5://127.0.0.1:9150"}
    widepipe_env(env, {"itemId": "b", "url": CLEARNET, "proxy": "127.0.0.1:9055"})
    assert env["WIDEPIPE_SOCKS_PROXY"] == "socks5://127.0.0.1:9150"


# ---------------------------------------------------------------------- the fix


def test_the_items_own_exit_is_handed_to_the_child():
    env = widepipe_env({}, {"itemId": "c", "url": CLEARNET,
                            "proxy": "127.0.0.1:9055"})
    assert env["WIDEPIPE_SOCKS_PROXY"] == "socks5h://127.0.0.1:9055", (
        "same normalization and the same scheme widepipe parses (SOCKS5_SCHEMES)")


def test_hidden_pull_routes_a_clearnet_child_too(monkeypatch):
    """The whole point of hidden_pull: with the promise on, a clearnet host rides
    the exit, and the child is not exempt from the promise. The control is the same
    item on the same hub with the promise off — no key written."""
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", "127.0.0.1:9055")
    off = widepipe_env({}, {"itemId": "d", "url": CLEARNET})
    assert "WIDEPIPE_SOCKS_PROXY" not in off, off
    monkeypatch.setenv("ABL_HUB_HIDDEN_PULL", "1")
    env = widepipe_env({}, {"itemId": "d", "url": CLEARNET})
    assert env["WIDEPIPE_SOCKS_PROXY"] == "socks5h://127.0.0.1:9055"


def test_an_onion_child_gets_an_exit_even_without_hidden_pull(monkeypatch):
    """widepipe's `resolve_route` rule 3 is a refusal, not a fallback: "an `.onion`
    destination with no usable route is a named refusal". `_proxies_for` already
    treats `.onion` as a floor rather than a flag, so the child inherits it — and
    the control is a hub with no exit configured at all, which still gets nothing."""
    monkeypatch.setenv("ABL_HUB_SOCKS_PROXY", "127.0.0.1:9055")
    env = widepipe_env({}, {"itemId": "e", "url": ONION})
    assert env["WIDEPIPE_SOCKS_PROXY"] == "socks5h://127.0.0.1:9055"
    monkeypatch.delenv("ABL_HUB_SOCKS_PROXY")
    assert "WIDEPIPE_SOCKS_PROXY" not in widepipe_env({}, {"itemId": "e", "url": ONION})


def test_a_host_the_proxy_cannot_reach_is_left_alone():
    """No URL at all (a metadata-only row) is not a route claim: `_proxies_for`
    answers None and the helper must not write an empty string, which widepipe
    would try to parse."""
    env = widepipe_env({}, {"itemId": "f"})
    assert "WIDEPIPE_SOCKS_PROXY" not in env
