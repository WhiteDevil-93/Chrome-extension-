"""Fingerprints: header order is the fingerprint, and gaps are not metronomic."""

from __future__ import annotations

import random
import sys

import pytest

from scraper.core.fingerprints import (
    CURL_CFFI_PRESETS,
    HEADER_ORDER,
    PROBE_SIZE,
    UA_POOL,
    Fingerprint,
    UnknownPreset,
    canonical,
    curl_cffi_available,
    header_names,
    next_gap,
    order_headers,
    preset,
)


def test_duplicate_names_differing_only_in_case_collapse():
    pairs = order_headers([("COOKIE", "upper"), ("Cookie", "canonical"), ("cookie", "lower")])
    assert pairs == [("Cookie", "lower")]


def test_cookie_is_sent_before_user_agent():
    names = header_names({"User-Agent": "ua", "Cookie": "session=abc", "Accept": "*/*"})
    # The discrimination test for this module: a dict-sent request puts Cookie
    # wherever the hash map lands it; browsers put identity last.
    assert names.index("Cookie") < names.index("User-Agent")
    assert names.index("Accept") < names.index("Cookie")


def test_referer_sits_between_fetch_metadata_and_encoding():
    names = header_names(
        {
            "Accept-Encoding": "gzip",
            "Referer": "https://127.0.0.1:9/page",
            "Sec-Fetch-Mode": "navigate",
        }
    )
    assert names.index("Sec-Fetch-Mode") < names.index("Referer") < names.index("Accept-Encoding")


def test_last_value_for_a_name_wins_and_case_is_canonicalised():
    pairs = order_headers([("cookie", "first"), ("Cookie", "second"), ("REFERER", "r")])
    assert pairs.count(("Cookie", "second")) == 1
    assert sum(1 for name, _ in pairs if name == "Cookie") == 1
    assert ("Referer", "r") in pairs
    assert canonical("x-request-id") == "X-Request-Id"


def test_unknown_names_keep_their_arrival_order_after_known_ones():
    names = header_names(
        {
            "X-Second-Extra": "2",
            "Accept": "*/*",
            "X-First-Extra": "1",
        }
    )
    assert names == ("Accept", "X-Second-Extra", "X-First-Extra")


def test_fingerprint_headers_are_ordered_and_referer_aware():
    fp = preset("chrome131")
    names = [name for name, _ in fp.headers()]
    assert names == sorted(names, key=HEADER_ORDER.index)
    assert "Sec-Ch-Ua" in names
    assert dict(fp.headers())["Sec-Fetch-Site"] == "none"
    with_ref = dict(fp.headers(referer="https://127.0.0.1:9/page"))
    assert with_ref["Sec-Fetch-Site"] == "same-origin"
    assert with_ref["Referer"] == "https://127.0.0.1:9/page"


def test_extra_headers_are_canonicalised_into_the_order():
    fp = Fingerprint("custom", "ua", extra={"x-test": "yes"})
    assert ("X-Test", "yes") in order_headers(fp.headers())


def test_preset_names_are_known_or_named_as_unknown():
    for name in CURL_CFFI_PRESETS:
        assert preset(name).name == name
    with pytest.raises(UnknownPreset) as refused:
        preset("edge99")
    assert "edge99" in str(refused.value)


def test_curl_cffi_is_probed_never_imported(monkeypatch):
    # The probe must not import the library. Isolate from any earlier test that
    # imported curl_cffi for real (e.g. the lane-2 impersonation path) — the
    # assertion is about what this call adds to sys.modules, not what the
    # process happens to hold.
    for name in [n for n in sys.modules if n == "curl_cffi" or n.startswith("curl_cffi.")]:
        monkeypatch.delitem(sys.modules, name, raising=False)
    result = curl_cffi_available()
    assert isinstance(result, bool)
    assert not any(n == "curl_cffi" or n.startswith("curl_cffi.") for n in sys.modules)


def test_gaps_are_lognormal_and_clamped():
    gaps = [next_gap(random.Random(seed)) for seed in range(300)]
    assert all(0.4 <= gap <= 9.0 for gap in gaps)
    assert len({round(gap, 6) for gap in gaps}) > 150  # never a metronome
    assert min(gaps) < 1.0 < max(gaps)


def test_gap_extremes_land_on_the_clamps():
    class Huge(random.Random):
        def lognormvariate(self, mu, sigma):
            return 1e9

    class Tiny(random.Random):
        def lognormvariate(self, mu, sigma):
            return 1e-9

    assert next_gap(Huge()) == 9.0
    assert next_gap(Tiny()) == 0.4


def test_probe_size_is_16k():
    assert PROBE_SIZE == 16 * 1024
    assert len(UA_POOL) >= 4
