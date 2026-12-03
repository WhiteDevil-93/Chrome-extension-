"""Request posture: what a real browser's request looks like.

Header ORDER is the part scrapers usually lose — a server that fingerprints
clients reads the sequence, not just the set — so headers here are carried as
ordered pairs and rendered through :func:`order_headers`. Gaps between requests
are lognormal rather than uniform: machine-timed even spacing is itself a tell.

curl_cffi presets are names this package can hand to an operator's own
curl_cffi install; the library is optional and never imported eagerly, so
nothing here depends on it being present.
"""

from __future__ import annotations

import math
import random
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from importlib import util as _import_util

PROBE_SIZE = 16 * 1024

# Realistic first-party sequence: navigation-ish headers first, identity last.
HEADER_ORDER: tuple[str, ...] = (
    "Host",
    "Connection",
    "Upgrade-Insecure-Requests",
    "Sec-Ch-Ua",
    "Sec-Ch-Ua-Mobile",
    "Sec-Ch-Ua-Platform",
    "Accept",
    "Accept-Language",
    "Sec-Fetch-Dest",
    "Sec-Fetch-Mode",
    "Sec-Fetch-Site",
    "Sec-Fetch-User",
    "Referer",
    "Accept-Encoding",
    "Cookie",
    "User-Agent",
)

UA_POOL: dict[str, str] = {
    "chrome-windows": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "chrome-mac": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/130.0.0.0 Safari/537.36"
    ),
    "firefox-windows": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0"
    ),
    "safari-mac": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
        "(KHTML, like Gecko) Version/17.4 Safari/605.1.15"
    ),
}

# curl_cffi impersonation targets, in the spelling that library accepts.
CURL_CFFI_PRESETS: tuple[str, ...] = (
    "chrome124",
    "chrome131",
    "firefox133",
    "safari17_0",
)


class UnknownPreset(ValueError):
    """A named preset this package does not know."""


@dataclass(frozen=True)
class Fingerprint:
    """One client's worth of posture."""

    name: str
    user_agent: str
    sec_ch_ua: str = ""
    sec_ch_ua_mobile: str = "?0"
    sec_ch_ua_platform: str = '""'
    accept: str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
    accept_language: str = "en-US,en;q=0.9"
    accept_encoding: str = "gzip, deflate, br"
    impersonation: str | None = None
    extra: Mapping[str, str] = field(default_factory=dict)

    def headers(self, referer: str | None = None) -> list[tuple[str, str]]:
        items: list[tuple[str, str]] = [
            ("Upgrade-Insecure-Requests", "1"),
            ("Accept", self.accept),
            ("Accept-Language", self.accept_language),
            ("Sec-Fetch-Dest", "document"),
            ("Sec-Fetch-Mode", "navigate"),
            ("Sec-Fetch-Site", "same-origin" if referer else "none"),
            ("Accept-Encoding", self.accept_encoding),
            ("User-Agent", self.user_agent),
        ]
        if self.sec_ch_ua:
            items.insert(0, ("Sec-Ch-Ua", self.sec_ch_ua))
            items.insert(1, ("Sec-Ch-Ua-Mobile", self.sec_ch_ua_mobile))
            items.insert(2, ("Sec-Ch-Ua-Platform", self.sec_ch_ua_platform))
        if referer:
            anchor = items.index(("Accept-Encoding", self.accept_encoding))
            items.insert(anchor, ("Referer", referer))
        for key, value in self.extra.items():
            items.append((key, value))
        return order_headers(items)


def preset(name: str) -> Fingerprint:
    """A named preset, or :class:`UnknownPreset` naming what is available."""
    known = {
        "chrome124": Fingerprint(
            "chrome124",
            UA_POOL["chrome-windows"],
            sec_ch_ua='"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
            sec_ch_ua_platform='"Windows"',
        ),
        "chrome131": Fingerprint(
            "chrome131",
            UA_POOL["chrome-mac"],
            sec_ch_ua='"Chromium";v="131", "Google Chrome";v="131", "Not(A:Brand";v="24"',
            sec_ch_ua_platform='"macOS"',
        ),
        "firefox133": Fingerprint(
            "firefox133", UA_POOL["firefox-windows"], accept_encoding="gzip, deflate, br, zstd"
        ),
        "safari17_0": Fingerprint(
            "safari17_0",
            UA_POOL["safari-mac"],
            sec_ch_ua="",
            accept="text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        ),
    }
    try:
        return known[name]
    except KeyError:
        raise UnknownPreset(f"unknown impersonation preset: {name}") from None


def curl_cffi_available() -> bool:
    """Whether the operator has curl_cffi installed (never imported here)."""
    return _import_util.find_spec("curl_cffi") is not None


def canonical(name: str) -> str:
    """Title-case a header name the way browsers send it (``REFERER`` -> ``Referer``).

    Case must fold here or a name that differs only in case is treated as a
    different header, and two spellings of ``Cookie`` reach the wire at once.
    """
    parts = str(name).split("-")
    return "-".join(part[:1].upper() + part[1:].lower() for part in parts if part)


def order_headers(headers: Iterable[tuple[str, str]] | Mapping[str, str]) -> list[tuple[str, str]]:
    """Reorder headers into browser sequence; unknown names keep their relative order.

    Last occurrence of a name wins, which is what a browser's own writer does.
    """
    pairs = list(headers.items()) if isinstance(headers, Mapping) else list(headers)
    latest: dict[str, str] = {}
    arrival: dict[str, int] = {}
    for index, (key, value) in enumerate(pairs):
        name = canonical(key)
        latest[name] = str(value)
        arrival[name] = index
    ranked: list[tuple[str, str]] = []
    for name in HEADER_ORDER:
        if name in latest:
            ranked.append((name, latest[name]))
    leftovers = sorted(
        (name for name in latest if name not in HEADER_ORDER), key=lambda name: arrival[name]
    )
    ranked.extend((name, latest[name]) for name in leftovers)
    return ranked


def header_names(headers: Iterable[tuple[str, str]] | Mapping[str, str]) -> tuple[str, ...]:
    return tuple(name for name, _ in order_headers(headers))


def next_gap(
    rng: random.Random | None = None,
    mu: float = -0.35,
    sigma: float = 0.65,
    floor: float = 0.4,
    cap: float = 9.0,
) -> float:
    """Seconds to sleep before the next request: lognormal, clamped both ends."""
    draw = (rng or random).lognormvariate(mu, sigma)
    if not math.isfinite(draw) or draw <= 0:
        return floor
    return min(cap, max(floor, draw))
