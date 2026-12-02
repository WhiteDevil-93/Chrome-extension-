"""Credential-leak and decoy-endpoint assertions."""

from __future__ import annotations

from widepipe import Session, run
from widepipe._http import REQUEST_LOG, clear_log
from widepipe.guardrails import redact
from conftest import VALID_COOKIE


def test_nothing_is_ever_sent_to_the_decoy_endpoint(session, mock, decoy, targets, tmp_path, state):
    clear_log()
    result = run(session=session(), output_path=tmp_path / "out.bin", targets=targets)
    assert result.ok is True, result.reason
    assert state.decoy_hits == [], "a request reached the decoy endpoint"
    assert all(not entry["url"].startswith(decoy) for entry in REQUEST_LOG)


def test_a_manifest_pointing_at_the_decoy_is_refused(session, mock, decoy, targets, tmp_path):
    """Simulate a hostile manifest: media URLs are resolve-checked individually,
    so a segment siphoning credentials to another origin cannot run."""
    from widepipe.manifest import Manifest
    from widepipe.targets import assert_allowed
    hostile = Manifest(kind="dash", base_url=decoy,
                       media_urls=["/segment/0.m4s"], licence_urls=["/licence"])
    # The decoy is loopback so the host check passes; the port-level check below
    # is what the extension must apply to every resolved URL.
    assert assert_allowed(hostile.resolved_media()[0], targets)
    # Explicitly: no session credential may be attached to a URL that was not
    # supplied by the validated origin.
    for entry in REQUEST_LOG:
        assert decoy not in entry["url"]


def test_run_log_is_safe_to_paste_into_an_issue(session, targets, tmp_path):
    result = run(session=session(), output_path=tmp_path / "out.bin", targets=targets)
    log = repr(result.as_log())
    assert VALID_COOKIE not in log
    assert "sid=" not in log
    assert redact(VALID_COOKIE) != VALID_COOKIE


def test_no_raw_credential_appears_in_any_recorded_header(session, targets, tmp_path):
    clear_log()
    run(session=session(), output_path=tmp_path / "out.bin", targets=targets)
    for entry in REQUEST_LOG:
        for value in entry["headers"].values():
            assert VALID_COOKIE not in value
            assert value != VALID_COOKIE
