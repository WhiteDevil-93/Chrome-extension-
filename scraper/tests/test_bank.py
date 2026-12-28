"""Session bank: sources, TTL, heartbeat, and a fail-closed browser seam.

The discrimination tests here are (a) the browser-profile seam failing closed by
name when the reader library is absent, and (b) no cookie value ever reaching
the health report or the log.
"""

from __future__ import annotations

import json
import sys
import types

import pytest

from scraper.core.logbook import Logbook
from scraper.session import bank
from scraper.session.bank import (
    BrowserCookiesUnavailable,
    Cookie,
    MalformedCookieStore,
    NoSessionRegistered,
    SessionBank,
    SessionUnavailable,
    SessionUnhealthy,
    domain_matches,
    render_cookies,
)

SECRET = "SUPERSECRET-cookie-value"
JAR_ITEM = type("JarItem", (), {})


def _jar_item(name, value, domain, *, secure=False, expires=None):
    item = JAR_ITEM()
    item.name = name
    item.value = value
    item.domain = domain
    item.path = "/"
    item.secure = secure
    item.expires = expires
    return item


def test_unknown_host_names_itself_and_the_fix():
    with pytest.raises(NoSessionRegistered) as exc:
        SessionBank().get("media.test")
    assert "media.test" in str(exc.value)
    assert "register" in str(exc.value)


def test_netscape_parsing_includes_httponly_secure_and_expiry_rules():
    text = "\n".join(
        [
            "# Netscape format",
            "# a plain comment line",
            "media.test\tTRUE\t/\tFALSE\t2147483647\tsid\tvalue-one",
            "#HttpOnly_.media.test\tTRUE\t/\tTRUE\t0\tsession\tvalue-two",
            "shortline\tonly",
        ]
    )
    cookies = bank.parse_netscape(text)
    assert [(c.name, c.domain, c.secure) for c in cookies] == [
        ("sid", "media.test", False),
        ("session", "media.test", True),
    ]
    by_name = {c.name: c for c in cookies}
    assert by_name["sid"].expires == 2147483647.0
    # expiry "0" is a session cookie, not an instantly-dead one.
    assert by_name["session"].expires is None


def test_netscape_value_keeps_embedded_tabs():
    cookies = bank.parse_netscape("media.test\tTRUE\t/\tFALSE\t0\tsig\ta\tb\tc")
    assert cookies[0].value == "a\tb\tc"


def test_json_parsing_accepts_both_shapes():
    bare = bank.parse_json_cookies('[{"name":"a","domain":"media.test","value":"1"}]')
    wrapped = bank.parse_json_cookies('{"cookies":[{"name":"a","domain":"media.test","value":"1"}]}')
    assert [c.name for c in bare] == [c.name for c in wrapped] == ["a"]


def test_json_expiry_aliases_and_nonpositive_become_none():
    cookies = bank.parse_json_cookies(
        json.dumps(
            [
                {"name": "a", "domain": "media.test", "expirationDate": 9999999999},
                {"name": "b", "domain": "media.test", "expiry": "0"},
                {"name": "c", "domain": "media.test"},
            ]
        )
    )
    by_name = {c.name: c for c in cookies}
    assert by_name["a"].expires == 9999999999.0
    assert by_name["b"].expires is None
    assert by_name["c"].expires is None


def test_malformed_cookie_store_is_classified():
    with pytest.raises(MalformedCookieStore):
        bank.parse_json_cookies("{not json")
    with pytest.raises(MalformedCookieStore):
        bank.parse_json_cookies('{"nope": 1}')
    with pytest.raises(MalformedCookieStore):
        bank._coerce("i am a string not a mapping")


def test_header_carries_only_live_cookies_for_that_host(clock):
    session = SessionBank(clock=clock).put(
        "media.test",
        [
            Cookie("good", "keep", ".media.test"),
            Cookie("dead", "gone", ".media.test", expires=999.0),
            Cookie("foreign", "elsewhere", ".other.com"),
        ],
    )
    assert session.cookie_header(clock.now, "media.test") == "good=keep"


def test_render_cookies_none_when_empty():
    assert render_cookies([]) is None


def test_domain_matches_is_not_a_substring_check():
    assert domain_matches(".example.com", "a.example.com") is True
    assert domain_matches("example.com", "example.com") is True
    assert domain_matches("notexample.com", "example.com") is False
    # a bare "example.com" cookie must not cover the look-alike host...
    assert domain_matches("example.com", "evil-example.com") is False
    # ...nor may a ".example.com" cookie, because the boundary is a dot.
    assert domain_matches(".example.com", "evil-example.com") is False


def test_expired_session_triggers_a_fresh_read_from_the_same_source(clock):
    reads = {"n": 0}

    def loader():
        reads["n"] += 1
        return [Cookie("sid", f"v{reads['n']}", ".media.test")]

    session_bank = SessionBank(clock=clock, ttl=50.0, refresh_after=1.0)
    session_bank.register("media.test", loader)
    assert session_bank.get("media.test").cookies[0].value == "v1"
    clock.advance(60)
    assert session_bank.get("media.test").cookies[0].value == "v2"
    assert reads["n"] == 2


def test_heartbeat_refreshes_only_aging_sessions(clock):
    reads = {"n": 0}

    def loader():
        reads["n"] += 1
        return [Cookie("sid", f"v{reads['n']}", ".media.test")]

    session_bank = SessionBank(clock=clock, ttl=100.0, refresh_after=0.75)
    session_bank.register("media.test", loader)
    session_bank.get("media.test")
    assert reads["n"] == 1
    assert session_bank.heartbeat() == []  # still fresh, nothing to do
    clock.advance(80)  # 80% of TTL with refresh_after=0.75 -> aging
    assert session_bank.heartbeat() == ["media.test"]
    assert session_bank.get("media.test").cookies[0].value == "v2"
    assert reads["n"] == 2


def test_failed_heartbeat_keeps_the_old_session_and_records_why(clock):
    reads = {"n": 0}

    def loader():
        reads["n"] += 1
        if reads["n"] > 1:
            raise OSError("profile locked")
        return [Cookie("sid", "still-valid", ".media.test")]

    session_bank = SessionBank(clock=clock, ttl=100.0, refresh_after=0.75)
    session_bank.register("media.test", loader)
    session_bank.get("media.test")
    clock.advance(80)
    # the aging read fails; get() keeps serving the still-live old session.
    assert session_bank.get("media.test").cookies[0].value == "still-valid"
    row = session_bank.health()[0]
    assert row["status"] == "aging"
    assert row["refresh_error"] == "OSError"


def test_all_cookies_expired_is_unhealthy_not_empty(clock):
    session_bank = SessionBank(clock=clock, ttl=0.0)  # session cookies only
    session_bank.put(
        "media.test",
        [Cookie("sid", "gone", ".media.test", expires=999.0)],
    )
    with pytest.raises(SessionUnhealthy):
        session_bank.get("media.test")


def test_has_never_reads_a_source():
    def loader():
        raise AssertionError("has() must not read the source")

    session_bank = SessionBank()
    session_bank.register("media.test", loader)
    assert session_bank.has("media.test") is True
    assert session_bank.has("nope.test") is False


def test_browser_seam_fails_closed_when_reader_absent(monkeypatch):
    # None in sys.modules makes `import browser_cookie3` raise ImportError without
    # ever touching the real library or the network.
    monkeypatch.setitem(sys.modules, "browser_cookie3", None)
    session_bank = SessionBank()
    session_bank.register_browser("media.test", browser="chrome")
    with pytest.raises(BrowserCookiesUnavailable) as exc:
        session_bank.get("media.test")
    assert bank.READER_LIBRARY in str(exc.value)


def test_browser_seam_reads_cookies_when_reader_present(monkeypatch, clock):
    seen = {}

    def chrome(domain=None):
        seen["domain"] = domain
        return [_jar_item("sid", "from-chrome", f".{domain}")]

    module = types.ModuleType("browser_cookie3")
    module.chrome = chrome
    monkeypatch.setitem(sys.modules, "browser_cookie3", module)

    session_bank = SessionBank(clock=clock)
    session_bank.register_browser("media.test", browser="chrome")
    session = session_bank.get("media.test")
    assert seen["domain"] == "media.test"
    assert session.cookie_header(clock.now) == "sid=from-chrome"
    assert session.source == "browser:chrome"


def test_health_and_log_never_carry_the_cookie_value(clock):
    session_bank = SessionBank(clock=clock)
    session_bank.put("media.test", [Cookie("sid", SECRET, ".media.test")])
    session_bank.get("media.test")

    dumped = json.dumps(session_bank.health())
    assert SECRET not in dumped
    assert "media.test" in dumped  # host and counts stay visible

    log = Logbook(clock=clock)
    log.event("session-health", health=session_bank.health())
    assert SECRET not in json.dumps(log.tail())


def test_empty_source_is_a_named_stop(clock):
    session_bank = SessionBank(clock=clock)
    session_bank.register("media.test", lambda: [])
    with pytest.raises(SessionUnavailable) as exc:
        session_bank.get("media.test")
    assert "no usable cookies" in str(exc.value)



def test_host_only_cookie_does_not_leak_to_a_sibling_subdomain(clock):
    session = SessionBank(clock=clock).put(
        "media.test",
        [Cookie("host", "exact", "media.test", host_only=True),
         Cookie("domain", "wide", ".test", host_only=False)])
    assert session.cookie_header(clock.now, "media.test") == "host=exact; domain=wide"
    assert session.cookie_header(clock.now, "sub.media.test") == "domain=wide"


def test_netscape_tailmatch_and_json_host_only_are_preserved():
    netscape = bank.parse_netscape(
        "media.test\tFALSE\t/\tFALSE\t0\thost\tvalue\n"
        ".test\tTRUE\t/\tFALSE\t0\tdomain\tvalue")
    assert netscape[0].host_only is True
    assert netscape[1].host_only is False
    parsed = bank.parse_json_cookies(
        '[{"name":"host","domain":"media.test","value":"v","hostOnly":true},'
        '{"name":"domain","domain":".test","value":"v","hostOnly":false}]')
    assert [cookie.host_only for cookie in parsed] == [True, False]
