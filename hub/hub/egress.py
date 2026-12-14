"""The hub's egress posture — what the next fetch will do with its IP.

The operator's rule (2026-12-14) is that the hub and the minting stay hidden: a
consumer on this machine must not learn the home IP from a hub download. The knobs
are real and they are applied at boot — `boot_server` (hub/__main__.py:340) copies
``socks_proxy`` and ``hidden_pull`` from config.json into ABL_HUB_SOCKS_PROXY and
ABL_HUB_HIDDEN_PULL, and it even prints a warning for the one footgun (hidden_pull
on, no socks set). Then the fact disappears: it goes to whatever console the hub was
launched from, /health does not carry it, and the console's Hub health panel says
nothing about the network at all. `hub status` reports the HOPS the last downloads
took (RT-ROUTE, from /api/summary) but not what the NEXT one will do — and on this
machine the hub that is actually running is an older build with no /api/summary, so
today the only way to ask "am I pulling hidden?" is to read config.json and trust
the boot path.

Measured while writing this: config.json carries ``socks_proxy: 127.0.0.1:9055`` and
``hidden_pull: true``; 9055 is OPEN, 9050 and 9150 are closed; and every one of the
420 completed rows has proxyBypassed=0 with proxy NULL, which cannot distinguish
"the exit served it" from "no exit was configured" — that is exactly what the
pending V16 `route` column fixes for new rows (lane2's `_route_name` keeps the proxy
URL verbatim), and nothing fixes for the question about the next item.

Per-item overrides still win over all of this: `_proxies_for` (lane2_direct.py:766)
reads the item's own `proxy` first, so a sender that names an exit rides it even
when hidden_pull is off. This module describes the hub's default, not every row.
"""

from __future__ import annotations

import os

SOCKS_ENV = "ABL_HUB_SOCKS_PROXY"
HIDDEN_ENV = "ABL_HUB_HIDDEN_PULL"
FALLBACK_ENV = "ABL_HUB_DIRECT_FALLBACK"


def socks_url(raw: str) -> str:
    """The same normalisation `_proxies_for` applies: a bare host:port is a
    socks5h:// URL, and an empty value stays empty (no proxy, not a wrong one)."""
    raw = (raw or "").strip()
    if not raw:
        return ""
    if raw.startswith(("socks5://", "socks5h://")):
        return raw
    return f"socks5h://{raw}"


def posture(environ=None) -> dict:
    """What this process would do with the next clearnet and the next .onion URL.

    `clearnet` is "exit" only when an exit exists AND hidden pull is on: with the
    flag off, `_proxies_for` returns None for a clearnet name and the request
    leaves through the home line, which is a fact about the configuration and not
    about a lane having failed. `onion` is "unreachable" with no exit because a
    bare resolver cannot name a .onion host (lane2 gives onion no direct hop for
    exactly that reason). `directFallback` mirrors `_attempts_for`, including its
    default: the leak is allowed unless the flag says otherwise, and hidden pull
    flips the default off because a direct hop is a disclosure there, not a retry.
    """
    env = os.environ if environ is None else environ
    socks = (env.get(SOCKS_ENV) or "").strip()
    hidden = _flag(env, HIDDEN_ENV)
    fallback = _flag(env, FALLBACK_ENV, default=not hidden)
    return {
        "socksProxy": socks,
        "socksUrl": socks_url(socks),
        "hiddenPull": hidden,
        "directFallback": fallback,
        "clearnet": "exit" if (socks and hidden) else "home line",
        "onion": "exit" if socks else "unreachable",
        "ipExposed": not (socks and hidden),
    }


def _flag(environ, name, default=False):
    """Tri-state env read against a supplied mapping. This is lane2's `_env_flag`
    with the environment passed in rather than read from the process, so a test can
    prove the tri-state default without editing the real one — the words are the
    same set on purpose and test_egress_posture pins that the two do not drift."""
    raw = (environ.get(name) or "").strip().lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "on")
