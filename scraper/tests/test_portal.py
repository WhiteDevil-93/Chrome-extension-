"""Portal: name the wall and the session it wants — and never retry on its own.

Every wall shape the engine can meet maps to a reason of the form
``login-wall:<signal>:<host>``; the reason is what goes in the logbook, so a
test asserts it matches the logbook's own reason-code grammar too.
"""

from __future__ import annotations

import pytest
from _servers import Router, serve

from scraper.core.logbook import REASON_RE, Logbook
from scraper.core.targets import TargetDenied
from scraper.session.bank import Cookie, SessionBank
from scraper.session.portal import LOGIN_MARKERS, Portal, Verdict
from scraper.testing import DEV_OPTIN, make_targets

HOST = "media.test"
URL = f"https://{HOST}/watch/42"


@pytest.fixture
def portal_cfg(monkeypatch):
    monkeypatch.setenv(DEV_OPTIN, "1")
    return make_targets(dev_hosts=(HOST,))


@pytest.mark.parametrize(
    ("status", "headers", "body", "signal"),
    [
        (401, {}, "", "http-401"),
        (403, {}, "", "http-403"),
        (302, {"Location": "https://media.test/login?next=/watch"}, "", "redirect-login"),
        (200, {"WWW-Authenticate": "Basic realm=x"}, "", "www-authenticate"),
        (200, {}, "<html>Please log in to continue</html>", "page-marker"),
        (200, {}, '<form><input type="password" name="pw"></form>', "password-form"),
    ],
)
def test_every_wall_shape_is_named(portal_cfg, status, headers, body, signal):
    verdict = Portal(targets=portal_cfg).classify(URL, status=status, headers=headers, body=body)
    assert verdict.needs_session is True
    assert verdict.retry is False
    assert verdict.host == HOST
    assert verdict.reason == f"login-wall:{signal}:{HOST}"


@pytest.mark.parametrize(
    ("status", "headers", "body"),
    [
        (200, {}, "<html><video src='/a.mp4'></video></html>"),
        (404, {}, "no such page"),
        (302, {"Location": "https://media.test/watch/43"}, ""),
    ],
)
def test_non_walls_are_not_walls(portal_cfg, status, headers, body):
    verdict = Portal(targets=portal_cfg).classify(URL, status=status, headers=headers, body=body)
    assert verdict.needs_session is False
    assert verdict.retry is False
    assert verdict.reason == "no-login-wall"


def test_held_session_is_named_as_one_you_have(portal_cfg):
    bank = SessionBank()
    bank.put(HOST, [Cookie("sid", "v", f".{HOST}")])
    verdict = Portal(bank=bank, targets=portal_cfg).classify(URL, status=401)
    assert verdict.has_session is True
    assert "you HAVE" in verdict.describe()
    assert HOST in verdict.describe()


def test_missing_session_names_what_to_import(portal_cfg):
    verdict = Portal(bank=SessionBank(), targets=portal_cfg).classify(URL, status=403)
    assert verdict.has_session is False
    assert f"missing session '{HOST}'" in verdict.describe()
    assert "do not retry" in verdict.describe()


def test_classifying_never_reads_a_session_source(portal_cfg):
    def loader():
        raise AssertionError("classify must not read the source")

    bank = SessionBank()
    bank.register(HOST, loader)
    verdict = Portal(bank=bank, targets=portal_cfg).classify(URL, status=200, body="ok")
    assert verdict.has_session is True  # a source exists, though it was never read


def test_portal_sends_nothing_itself(portal_cfg):
    router = Router()
    with serve(router) as server:
        Portal(targets=portal_cfg).classify(server.url_for("/watch"), status=200, body="")
        assert server.router.count() == 0


def test_out_of_scope_url_is_refused_before_classification():
    with pytest.raises(TargetDenied):
        Portal(targets=make_targets(dev_hosts=())).classify("https://unlisted.test/x", status=401)


def test_wall_reason_is_a_legal_logbook_reason(portal_cfg):
    log = Logbook()
    verdict = Portal(targets=portal_cfg, logbook=log).classify(URL, status=401)
    assert REASON_RE.match(verdict.reason)
    line = log.decide("portal-check", verdict, verdict.reason)
    assert line["reason"] == verdict.reason
    assert line["allowed"] is False


def test_every_marker_string_trips_the_page_marker(portal_cfg):
    portal = Portal(targets=portal_cfg)
    for marker in LOGIN_MARKERS:
        assert portal.classify(URL, status=200, body=f"<p>{marker}</p>").needs_session is True


def test_verdict_describe_for_no_wall():
    verdict = Verdict(False, HOST, False, False, "no-login-wall")
    assert "no login wall" in verdict.describe()
