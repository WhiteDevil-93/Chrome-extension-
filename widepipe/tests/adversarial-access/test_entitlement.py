"""No valid session, no download — the hard rule."""

from __future__ import annotations

import pytest
from widepipe._http import REQUEST_LOG, clear_log

from widepipe import Session, SessionError, bootstrap_session, run


def test_missing_session_credential_is_refused_before_any_request(session, targets, tmp_path):
    clear_log()
    bare = Session(origin=session().origin, entitled=True)
    with pytest.raises(SessionError, match="no session credential"):
        bootstrap_session(bare, targets)
    assert REQUEST_LOG == [], "a credential-less run must not touch the network"


def test_operator_must_assert_entitlement(session, targets):
    unasserted = Session(origin=session().origin, cookie_header="sid=x", entitled=False)
    with pytest.raises(SessionError, match="did not assert entitlement"):
        bootstrap_session(unasserted, targets)


def test_403_entitlement_denial_aborts_and_never_escalates(session, targets, tmp_path, state):
    denied = session(cookie_header="sid=someone-elses-session")
    result = run(session=denied, output_path=tmp_path / "out.bin", targets=targets)
    assert result.ok is False
    assert "session-validated" not in result.stages
    assert not (tmp_path / "out.bin").exists()
    assert state.licence_calls == 0


def test_429_is_a_rate_limit_not_an_authorization_denial(session, targets, state):
    state.gate_mode = "429"
    result = run(session=session(), output_path="/tmp/never.bin", targets=targets)
    assert result.ok is False
    assert "rate limited" in result.reason.lower()
    assert state.licence_calls == 0


def test_valid_entitled_session_completes_the_mock_path(session, targets, tmp_path, state):
    out = tmp_path / "out.bin"
    result = run(session=session(), output_path=out, targets=targets)
    assert result.ok is True, result.reason
    assert result.stages[0] == "session-validated"
    assert "mock-licence-accepted" in result.stages
    assert out.exists() and out.stat().st_size > 0
    assert state.licence_calls == 1
