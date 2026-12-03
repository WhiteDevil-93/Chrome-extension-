"""Replay detection and classification invariants."""

from __future__ import annotations

from widepipe.classify import classify_http, paywall_state

from widepipe import MockLicenceClient, bootstrap_session


def test_replayed_licence_nonce_is_rejected(session, mock, targets, state):
    # A licence call is only meaningful against a bootstrapped session; the replay
    # below is deliberately the second call the server sees for it.
    bootstrap_session(session(), targets)
    endpoint = f"{mock}/licence"

    # A single-use nonce: the client generates a fresh one per call, so force
    # the server to have seen it first, then replay it.
    import json

    from widepipe._http import request
    seen = "forced-seen-nonce"
    state.nonces.add(seen)
    body = json.dumps({"nonce": seen, "challenge": "00", "session": "operator-owned"}).encode()
    status, _, _ = request("POST", endpoint,
                           headers={**session().headers(), "Content-Type": "application/json"},
                           body=body)
    assert status == 403
    assert state.licence_calls == 1


def test_a_fresh_nonce_is_accepted_once(session, mock, targets):
    validated = bootstrap_session(session(), targets)
    client = MockLicenceClient(validated, targets)
    reply = client.request(f"{mock}/licence", b"synthetic-challenge")
    assert reply.status == 200
    assert reply.opaque_key_id.startswith("synthetic-key-")


def test_licence_from_an_unentitled_session_is_refused(session, mock, targets, state):
    # Same client, but the request carries no operator credential.
    import json

    from widepipe._http import request
    body = json.dumps({"nonce": "another-nonce", "challenge": "00"}).encode()
    status, _, _ = request("POST", f"{mock}/licence",
                           headers={"Content-Type": "application/json"}, body=body)
    assert status == 403


def test_404_is_not_an_expired_signature():
    verdict = classify_http(404)
    assert verdict.kind == "missing-resource"
    assert verdict.stop is True
    assert "expired" not in verdict.note.lower() or "not proof" in verdict.note


def test_410_is_the_expired_signature_path():
    verdict = classify_http(410)
    assert verdict.kind == "expired-signature"
    assert verdict.retry is True


def test_429_and_403_are_distinct_paths():
    assert classify_http(429).kind == "rate-limited"
    assert classify_http(403).kind == "entitlement-denied"
    assert classify_http(403).retry is False


def test_200_html_is_a_payload_mismatch_not_a_success():
    verdict = classify_http(200, "text/html", b"<html>denied</html>")
    assert verdict.kind == "payload-not-media"


def test_missing_paywall_marker_is_unknown_not_free():
    assert paywall_state("<html><body>video</body></html>") == "unknown"
    assert paywall_state('{"isAccessibleForFree": false}') == "paywalled"
    assert paywall_state("") == "unknown"
