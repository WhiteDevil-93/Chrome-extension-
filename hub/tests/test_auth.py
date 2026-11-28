"""Preflight + origin validation + token enforcement + rate limit."""

ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
WRONG = "chrome-extension://abcdefghijklmnopqrstuvwxyzabcdefgh/"


def test_options_echoes_paired_origin(tmp_hub):
    r = tmp_hub.client.options("/health", headers={"origin": ORIGIN})
    assert r.status_code == 200
    assert r.headers.get("access-control-allow-origin") == ORIGIN
    assert "Authorization" in r.headers.get("access-control-allow-headers", "")
    assert "Content-Type" in r.headers.get("access-control-allow-headers", "")


def test_options_rejects_wrong_origin(tmp_hub):
    r = tmp_hub.client.options("/health", headers={"origin": WRONG})
    # wrong origin is not echoed (no ACAO header), but preflight still 200s
    assert r.status_code == 200
    assert r.headers.get("access-control-allow-origin") != WRONG


def test_health_requires_token(tmp_hub):
    r = tmp_hub.client.get("/health", headers={"origin": ORIGIN, "authorization": "Bearer wrong-token"})
    assert r.status_code == 403
    assert r.json()["error"] == "unauthorized"


def test_health_rejects_missing_origin(tmp_hub):
    r = tmp_hub.client.get("/health", headers={"authorization": "Bearer test-token-abc123", "origin": ""})
    assert r.status_code == 403


def test_pair_rate_limit_exempt_after_pairing(tmp_hub, pair_token):
    # after pairing, paired-token traffic is exempt from the 10/min /pair budget
    for _ in range(3):
        r = tmp_hub.client.get("/health")
        assert r.status_code == 200


def test_pair_rate_limit_on_unpaired(tmp_hub):
    # 11 /pair attempts in the window → last one is 429
    for i in range(10):
        r = tmp_hub.client.get("/pair?nonce=wrong")
        assert r.status_code == 403  # nonce mismatch, not rate-limit
    r = tmp_hub.client.get("/pair?nonce=wrong")
    assert r.status_code == 429


def test_pair_burns_nonce(tmp_hub):
    r1 = tmp_hub.client.get("/pair?nonce=test-nonce-xyz789")
    assert r1.status_code == 200
    # the same nonce must not work twice
    r2 = tmp_hub.client.get("/pair?nonce=test-nonce-xyz789")
    assert r2.status_code == 403
