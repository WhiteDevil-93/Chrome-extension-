"""Session rider: one origin's cookie to one origin's request, never further.

The mandatory cookie-leak test is here: seven origins each hold a secret, and
no request may carry a secret that is not its own. The public-suffix case
(``x.co.uk`` vs ``y.co.uk``) is the one a two-label rule would fail, so it is
called out explicitly.
"""

from __future__ import annotations

import pytest

from scraper.core.fingerprints import preset
from scraper.core.logbook import Logbook
from scraper.core.targets import TargetDenied
from scraper.session.bank import Cookie, SessionBank
from scraper.session.rider import SessionHostMismatch, SessionRider, registrable_host
from scraper.testing import DEV_OPTIN, make_targets

LEAK_HOSTS = (
    "a.com",
    "b.com",
    "example.com",
    "evil-example.com",
    "x.co.uk",
    "y.co.uk",
    "media.test",
)
# cdn.example.com is allowlisted but has no jar of its own: its requests must be
# served from example.com's jar, which is what the subdomain-sharing test proves.
ALLOW_EXTRA = ("cdn.example.com",)


@pytest.fixture
def leak_bank():
    session_bank = SessionBank()
    for host in LEAK_HOSTS:
        session_bank.put(host, [Cookie("sid", f"{host}-SECRET", f".{host}")])
    return session_bank


@pytest.fixture
def leak_targets(monkeypatch):
    monkeypatch.setenv(DEV_OPTIN, "1")
    return make_targets(dev_hosts=LEAK_HOSTS + ALLOW_EXTRA)


@pytest.fixture
def leak_rider(leak_bank, leak_targets):
    return SessionRider(bank=leak_bank, targets=leak_targets)


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://www.example.com/x", "example.com"),
        ("https://api.sub.example.co.uk/x", "example.co.uk"),
        ("https://x.co.uk/x", "x.co.uk"),
        ("http://127.0.0.1:8080/x", "127.0.0.1"),
        ("https://localhost/x", "localhost"),
        ("https://evil-example.com/x", "evil-example.com"),
        ("//cdn.example.com/a/b", "example.com"),
    ],
)
def test_registrable_host_table(url, expected):
    assert registrable_host(url) == expected


def test_each_origin_gets_only_its_own_cookie(leak_rider):
    for host in LEAK_HOSTS:
        header = leak_rider.cookie_header(f"https://{host}/watch/1")
        assert header == f"sid={host}-SECRET", host
    # the classic leak: every OTHER secret must be absent from any one header.
    header = leak_rider.cookie_header("https://a.com/watch/1")
    for host in LEAK_HOSTS:
        if host != "a.com":
            assert f"{host}-SECRET" not in header


def test_public_suffix_neighbours_do_not_share_a_jar(leak_rider):
    session = leak_rider.session_for("https://x.co.uk/x")
    assert session.cookie_header(1000.0, "x.co.uk") == "sid=x.co.uk-SECRET"
    assert "y.co.uk-SECRET" not in session.cookie_header(1000.0, "y.co.uk")
    # handing x.co.uk's session to y.co.uk yields nothing, not a leak.
    assert leak_rider.cookie_header("https://y.co.uk/x", session=session) is None


def test_subdomain_shares_the_apex_jar(leak_rider):
    header = leak_rider.cookie_header("https://cdn.example.com/media.ts")
    assert header == "sid=example.com-SECRET"


def test_hop_withholds_a_foreign_session_without_losing_the_hop(leak_rider):
    foreign = leak_rider.bank.get("a.com")
    hop = leak_rider.hop("https://b.com/media.ts", session=foreign)
    assert hop.cookie is None
    assert hop.reason == "cookie-withheld:cross-domain"
    assert hop.host == "b.com"


def test_hop_log_names_the_withholding_and_holds_no_secret(leak_bank, leak_targets):
    log = Logbook()
    rider = SessionRider(bank=leak_bank, targets=leak_targets, logbook=log)
    rider.hop("https://b.com/media.ts", session=leak_bank.get("a.com"))
    event = log.tail(1)[0]
    assert event["reason"] == "cookie-withheld:cross-domain"
    assert "a.com-SECRET" not in str(event)
    assert "SECRET" not in str(event)


def test_attach_accepts_same_family_and_refuses_a_stranger(leak_rider):
    example = leak_rider.bank.get("example.com")
    assert leak_rider.attach(example, "https://cdn.example.com/x") == "sid=example.com-SECRET"
    with pytest.raises(SessionHostMismatch) as exc:
        leak_rider.attach(example, "https://evil-example.com/x")
    assert "evil-example.com" in str(exc.value)


def test_attach_refuses_when_nothing_is_live(leak_targets):
    from scraper.session.bank import SessionUnavailable

    session_bank = SessionBank()
    # expires=1.0 is far in the past against the rider's real-time clock.
    dead = session_bank.put("example.com", [Cookie("sid", "x", ".example.com", expires=1.0)])
    rider = SessionRider(bank=session_bank, targets=leak_targets)
    with pytest.raises(SessionUnavailable):
        rider.attach(dead, "https://example.com/x")


def test_header_is_deduped_and_ordered_around_referer_and_user_agent(leak_rider):
    rider = SessionRider(
        bank=leak_rider.bank, targets=leak_rider.targets, fingerprint=preset("chrome131")
    )
    headers = rider.headers(
        "https://media.test/x",
        referer="https://media.test/landing",
        extra=[("cookie", "sid=dup")],
    )
    cookie_entries = [value for name, value in headers if name.lower() == "cookie"]
    assert cookie_entries == ["sid=media.test-SECRET"]
    names = [name for name, _ in headers]
    assert names.index("Referer") < names.index("Cookie") < names.index("User-Agent")


def test_secure_cookie_never_crosses_to_http(leak_targets):
    session_bank = SessionBank()
    session_bank.put("media.test", [Cookie("sid", "locked", ".media.test", secure=True)])
    rider = SessionRider(bank=session_bank, targets=leak_targets)
    assert rider.cookie_header("http://media.test/x") is None
    assert rider.cookie_header("https://media.test/x") == "sid=locked"


def test_hop_off_allowlist_is_refused_before_any_session_work(leak_bank, leak_targets):
    rider = SessionRider(bank=leak_bank, targets=leak_targets)
    with pytest.raises(TargetDenied) as exc:
        rider.hop("https://unlisted-host.test/x?token=topsecret")
    assert "topsecret" not in str(exc.value)


def test_no_session_yields_no_header_no_cookie_and_no_hop_headers(leak_targets):
    rider = SessionRider(bank=SessionBank(), targets=leak_targets)
    assert rider.cookie_header("https://media.test/x") is None
    hop = rider.hop("https://media.test/x")
    assert hop.reason == "no-session"
    assert hop.cookie is None
    assert hop.headers == ()


def test_loopback_is_its_own_origin_and_gets_its_cookie(targets_cfg):
    session_bank = SessionBank()
    session_bank.put("127.0.0.1", [Cookie("sid", "fixture", "127.0.0.1")])
    rider = SessionRider(bank=session_bank, targets=targets_cfg)
    assert rider.cookie_header("http://127.0.0.1:8080/x") == "sid=fixture"
