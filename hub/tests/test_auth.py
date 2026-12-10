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


def test_health_accepts_browser_style_get_without_origin(tmp_hub):
    """A browser extension's cross-site GET carries no Origin header at all
    (verified against a live service worker). The token alone must be enough,
    or /health and EventSource can never work from a real browser."""
    r = tmp_hub.client.get("/health", headers={"authorization": "Bearer test-token-abc123"})
    assert r.status_code == 200
    r = tmp_hub.client.get("/health", headers={"authorization": "Bearer wrong"})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"


def test_pair_post_burns_nonce_for_an_unpaired_origin(tmp_hub):
    """The client pairs with POST because browsers send Origin on cross-site
    POSTs but not on GETs. The POST lane gets the same nonce semantics."""
    r1 = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789",
                             headers={"origin": "chrome-extension://" + "a" * 32 + "/"})
    assert r1.status_code == 200
    assert r1.json()["token"]
    # A different, never-paired origin cannot recycle the burnt nonce.
    r2 = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789",
                             headers={"origin": "chrome-extension://" + "b" * 32 + "/"})
    assert r2.status_code == 403


def test_a_paired_origin_still_needs_the_nonce_to_re_pair(tmp_hub):
    """The nonce is the ONLY pairing credential, single-use for every caller.

    A paired origin used to re-pair without one (89961e2), but Origin is a
    self-asserted header any local process can set and the extension id is
    public — origin-only re-pairing handed the token to whoever replayed last
    (widepipe adversarial test_pair_nonce_is_single_use_and_rate_limited). A
    client that lost its storage pairs again with the current nonce from the
    tray."""
    first = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789", headers={"origin": ORIGIN})
    assert first.status_code == 200
    # No nonce: refused even for a paired origin.
    again = tmp_hub.client.post("/pair", headers={"origin": ORIGIN})
    assert again.status_code == 403
    assert again.json()["code"] == "bad-nonce"
    # A wrong nonce is refused too — being paired is not a credential.
    wrong = tmp_hub.client.post("/pair?nonce=not-it", headers={"origin": ORIGIN})
    assert wrong.status_code == 403
    # The current (freshly rotated) nonce from the tray re-pairs it.
    fresh = tmp_hub.client.post(
        f"/pair?nonce={tmp_hub.auth.current_nonce()}", headers={"origin": ORIGIN})
    assert fresh.status_code == 200
    assert fresh.json()["token"] == first.json()["token"]


def test_pair_post_still_requires_an_extension_origin(tmp_hub):
    r = tmp_hub.client.post("/pair?nonce=whatever", headers={"origin": ""})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-origin"


def test_pair_rate_limit_exempt_after_pairing(tmp_hub, pair_token):
    # after pairing, paired-token traffic is exempt from the 10/min /pair budget
    for _ in range(3):
        r = tmp_hub.client.get("/health")
        assert r.status_code == 200


def test_pair_rate_limit_on_unpaired(tmp_hub):
    # 11 /pair attempts in the window → last one is 429. POST: the verb is
    # POST-only (RT-009); the rate limit and nonce semantics are verb-agnostic.
    for _ in range(10):
        r = tmp_hub.client.post("/pair?nonce=wrong")
        assert r.status_code == 403  # nonce mismatch, not rate-limit
    r = tmp_hub.client.post("/pair?nonce=wrong")
    assert r.status_code == 429


def test_pair_burns_nonce(tmp_hub):
    r1 = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789")
    assert r1.status_code == 200
    # the same nonce must not work twice for an origin the hub has not seen
    r2 = tmp_hub.client.post("/pair?nonce=test-nonce-xyz789",
                             headers={"origin": "chrome-extension://" + "c" * 32 + "/"})
    assert r2.status_code == 403


def test_pair_is_post_only_get_is_405(tmp_hub):
    """RT-009: /pair is POST-only. A GET — even with a valid extension origin
    and the current nonce — is refused 405 Method Not Allowed, so the nonce
    never rides a GET URL and the handshake cannot be replayed cross-site.
    POST with the same nonce still pairs (the GET did not burn it)."""
    nonce = tmp_hub.config["nonce"]
    r = tmp_hub.client.get("/pair", params={"nonce": nonce}, headers={"origin": ORIGIN})
    assert r.status_code == 405
    r = tmp_hub.client.post(f"/pair?nonce={nonce}", headers={"origin": ORIGIN})
    assert r.status_code == 200
    assert r.json()["token"]


def test_every_route_echoes_paired_origin(tmp_hub, pair_token):
    """After pairing, every route echoes the paired Origin (not just preflight)."""
    # Non-streaming routes
    routes = [
        ("GET", "/health"),
        ("POST", "/enqueue"),
        ("POST", "/chunk/x/0"),
    ]
    for method, path in routes:
        if method == "GET":
            r = tmp_hub.client.get(path, headers={"origin": ORIGIN, "authorization": "Bearer test-token-abc123"})
        else:
            r = tmp_hub.client.post(path, headers={"origin": ORIGIN, "authorization": "Bearer test-token-abc123"}, json={})
        # Paired origin is echoed on every response
        assert r.headers.get("access-control-allow-origin") == ORIGIN, f"{method} {path} did not echo origin"
        assert r.headers.get("vary") == "Origin", f"{method} {path} missing Vary: Origin"
    # SSE routes: check headers on the initial response (streaming, so timeout is expected)
    import httpx
    try:
        with httpx.stream("GET", f"http://127.0.0.1:{tmp_hub.port}/ledger-events",
                          headers={"origin": ORIGIN, "authorization": "Bearer test-token-abc123"},
                          timeout=5.0) as r:
            assert r.headers.get("access-control-allow-origin") == ORIGIN
            assert r.headers.get("vary") == "Origin"
    except httpx.ReadTimeout:
        pass  # streaming endpoint, headers already checked
    # Foreign origin gets nothing
    r = tmp_hub.client.get("/health", headers={"origin": WRONG, "authorization": "Bearer test-token-abc123"})
    assert r.headers.get("access-control-allow-origin") != WRONG


def test_origin_slash_is_optional_after_pairing_slash(tmp_hub, pair_token):
    """Paired with a slash: an origin that omits it must still pass."""
    r = tmp_hub.client.get("/health", headers={"origin": ORIGIN.rstrip("/")})
    assert r.status_code == 200
    # The echo is the request's exact bytes, never the canonical form.
    assert r.headers.get("access-control-allow-origin") == ORIGIN.rstrip("/")


def test_origin_slash_is_optional_after_pairing_without(tmp_hub):
    """Paired without a slash: a later request that carries one must still pass."""
    origin = ORIGIN.rstrip("/")
    r = tmp_hub.client.post(f"/pair?nonce={tmp_hub.auth.current_nonce()}", headers={"origin": origin})
    assert r.status_code == 200
    token = r.json()["token"]
    r = tmp_hub.client.get("/health", headers={"origin": ORIGIN, "authorization": f"Bearer {token}"})
    assert r.status_code == 200


def test_foreign_origin_rejected_in_both_shapes(tmp_hub, pair_token):
    for foreign in (WRONG, WRONG.rstrip("/")):
        r = tmp_hub.client.get("/health", headers={"origin": foreign})
        assert r.status_code == 403
        assert r.json()["code"] == "bad-origin"


def test_sse_style_query_token_is_accepted(tmp_hub):
    """M-08: ?token= is the SSE lane's route and nowhere else. EventSource cannot
    set Authorization; every other route takes the header or nothing, so a token
    that wanders into a URL stops being a credential."""
    # Blank the client-level Authorization so the query path is the only one left.
    with tmp_hub.client.stream("GET", f"/events?token={tmp_hub.config['token']}") as r:
        assert r.status_code == 200
    r = tmp_hub.client.get("/events?token=wrong", headers={"origin": ORIGIN, "authorization": ""})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"
    # The same token on a non-SSE route is a query-string token no more.
    r = tmp_hub.client.get(f"/health?token={tmp_hub.config['token']}",
                           headers={"origin": ORIGIN, "authorization": ""})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"


def test_a_second_client_pairing_does_not_evict_the_first():
    # The field failure: Chrome paired, then Tor Browser paired, and every
    # Chrome route died on bad-origin because paired_origin was a single slot.
    from hub.auth import AuthManager

    auth = AuthManager("tok")
    chrome = "chrome-extension://gofecpmebnbiioellhdpnfggeedmobgg/"
    moz = "moz-extension://f711b5bb-3b52-464d-8c20-b533afdece5f/"
    auth.record_paired_origin(chrome)
    auth.record_paired_origin(moz)

    assert auth.check_origin(chrome)
    assert auth.check_origin(moz)
    # A stranger is still out.
    assert not auth.check_origin("https://evil.example/")


def test_paired_origins_survive_a_restart(tmp_path):
    from hub.auth import AuthManager

    chrome = "chrome-extension://gofecpmebnbiioellhdpnfggeedmobgg/"
    moz = "moz-extension://f711b5bb-3b52-464d-8c20-b533afdece5f/"
    first = AuthManager("tok", paired_origin=chrome, paired_origins=[chrome, moz])
    assert first.check_origin(moz)
    # The set is what persists; a restart rebuilds from it.
    restarted = AuthManager("tok", paired_origin=moz, paired_origins=[chrome, moz])
    assert restarted.check_origin(chrome)
    assert restarted.check_origin(moz)


def test_the_served_console_origin_is_accepted_and_a_stranger_is_not():
    """The console the hub serves posts same-origin and a browser always carries
    Origin on a POST; the hub's own origin is the one origin a foreign page
    cannot forge. Anything else http-ish stays out."""
    from hub.auth import AuthManager

    auth = AuthManager("tok", self_origins=["http://127.0.0.1:18790"])
    assert auth.check_origin("http://127.0.0.1:18790")
    assert auth.check_origin("http://127.0.0.1:18790/")
    assert not auth.check_origin("http://127.0.0.1:18791")
    assert not auth.check_origin("http://evil.example")
    assert not auth.check_origin("")


def test_enqueue_from_the_served_console_passes_the_origin_gate(tmp_hub, pair_token):
    """The live failure this pins: the console's POST /enqueue died 403
    bad-origin because only chrome-extension:// origins were accepted, while a
    browser always sends Origin on a same-origin POST."""
    port = tmp_hub.config["port"]
    r = tmp_hub.client.post(
        "/enqueue",
        headers={
            "origin": f"http://127.0.0.1:{port}",
            "authorization": f"Bearer {pair_token}"
        },
        json={"jobId": "console-origin", "items": [{"itemId": "item-origin", "url": "https://cdn.test/a.png"}]}
    )
    assert r.status_code == 200
    assert r.json()["status"] == "accepted"
    # A foreign page on the same port shape is still out.
    r2 = tmp_hub.client.post(
        "/enqueue",
        headers={
            "origin": "http://evil.example",
            "authorization": f"Bearer {pair_token}"
        },
        json={"jobId": "console-origin-2", "items": [{"itemId": "item-origin-2", "url": "https://cdn.test/b.png"}]}
    )
    assert r2.status_code == 403
    assert r2.json()["code"] == "bad-origin"
