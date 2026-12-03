"""The allowlist is a scope guardrail, not a grant of entitlement."""

from __future__ import annotations

import pytest

from widepipe import TargetDenied, assert_allowed
from widepipe._http import request, REQUEST_LOG
from widepipe.guardrails import GuardrailError, require_opt_in
from conftest import VALID_COOKIE


def test_live_service_origin_is_refused_even_with_a_subscription(targets):
    with pytest.raises(TargetDenied, match="not in allowlist"):
        assert_allowed("https://paid-service.example/manifest.mpd", targets)
    with pytest.raises(TargetDenied, match="explicitly denied"):
        assert_allowed("https://third-party-service.example/video", targets)


def test_foreign_origin_cannot_be_reached_through_the_pipeline(session, targets, tmp_path):
    from widepipe import run
    result = run(session=session(origin="https://paid-service.example"),
                 output_path=tmp_path / "out.bin", targets=targets)
    assert result.ok is False
    assert "not in allowlist" in result.reason
    assert not (tmp_path / "out.bin").exists()


def test_dev_origin_requires_both_an_entry_and_the_opt_in(tmp_path, monkeypatch):
    cfg = {
        "allow": {"loopback": ["127.0.0.1"], "dev_opt_in_env": "WIDEPIPE_ALLOW_DEV_TARGETS"},
        "dev": [{"host": "staging.internal.example"}],
        "deny": {"hosts": []},
    }
    monkeypatch.delenv("WIDEPIPE_ALLOW_DEV_TARGETS", raising=False)
    with pytest.raises(TargetDenied, match="requires WIDEPIPE_ALLOW_DEV_TARGETS=1"):
        assert_allowed("https://staging.internal.example/manifest.mpd", cfg)
    monkeypatch.setenv("WIDEPIPE_ALLOW_DEV_TARGETS", "1")
    assert assert_allowed("https://staging.internal.example/manifest.mpd", cfg) \
        == "https://staging.internal.example"


def test_the_shipped_onion_origin_still_needs_the_opt_in(monkeypatch):
    """An allowlist entry widens scope; it does not widen the network path."""
    from widepipe.targets import auth_required_for, load_targets

    onion = "retroprn6ypndxb5nt4fogmrlmxbv6ba72zee45mp3pror72fkhbpuyd.onion"
    shipped = load_targets()
    assert onion in {entry["host"] for entry in shipped["dev"]}
    url = f"http://{onion}/channels/2-in-1-4some-1-2/"

    monkeypatch.delenv("WIDEPIPE_ALLOW_DEV_TARGETS", raising=False)
    with pytest.raises(TargetDenied, match="requires WIDEPIPE_ALLOW_DEV_TARGETS=1"):
        assert_allowed(url, shipped)

    monkeypatch.setenv("WIDEPIPE_ALLOW_DEV_TARGETS", "1")
    assert assert_allowed(url, shipped) == f"http://{onion}"
    # Public channel pages, no onion session in the bank — and the global
    # fail-closed default for every other host is untouched.
    assert auth_required_for(url, shipped) is False
    assert auth_required_for("https://anything.example/x", shipped) is True


def test_non_http_schemes_are_refused(targets):
    for url in ("file:///C:/keys/device.wvd", "javascript:alert(1)", "data:text/plain,x"):
        with pytest.raises(TargetDenied):
            assert_allowed(url, targets)


def test_the_live_path_opt_in_fails_closed(monkeypatch):
    monkeypatch.delenv("WIDEPIPE_ENABLE_LIVE_PATH", raising=False)
    with pytest.raises(GuardrailError, match="core ships no live"):
        require_opt_in("CDM credential read")


def test_redaction_never_leaks_signed_query_or_tokens():
    from widepipe import redact
    dirty = ("POST https://cdn.example/x.mp4?X-Amz-Signature=abc123&token=secret "
             "Authorization: Bearer eyJhbGciOi.sig Cookie: sid=abcd")
    clean = redact(dirty)
    for secret in ("abc123", "secret", "eyJhbGciOi", "sid=abcd"):
        assert secret not in clean, f"leaked {secret}"
    assert "[REDACTED" in clean


def test_request_log_is_redacted(mock, session, targets, tmp_path):
    from widepipe import run
    run(session=session(), output_path=tmp_path / "out.bin", targets=targets)
    assert REQUEST_LOG, "expected recorded requests"
    for entry in REQUEST_LOG:
        assert VALID_COOKIE not in str(entry), "raw cookie reached the request log"
        assert "operator-owned-synthetic-session" not in str(entry)
    assert any("[REDACTED]" in str(entry) for entry in REQUEST_LOG)
