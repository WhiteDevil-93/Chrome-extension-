"""RT-008: the SSE stream authenticates with a short-lived single-use ticket,
not the bearer token in the URL. ?token= is kept as a deprecated fallback so an
old client is not cut off — that fallback is the regression pin."""

import threading
import time

import httpx


def _mint(tmp_hub, token=None):
    r = tmp_hub.client.post("/events-ticket", headers={"origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop/",
                                                        "authorization": f"Bearer {token or tmp_hub.config['token']}"})
    assert r.status_code == 200, r.text
    return r.json()["ticket"]


def test_events_ticket_requires_a_bearer(tmp_hub):
    """A ticket is minted only by an authenticated caller; the unauthenticated
    POST is refused like every other authenticated route."""
    anonymous = httpx.Client(base_url=f"http://127.0.0.1:{tmp_hub.port}", timeout=10.0)
    r = anonymous.post("/events-ticket")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"
    anonymous.close()


def test_events_ticket_is_single_use(tmp_hub):
    ticket = _mint(tmp_hub)
    with tmp_hub.client.stream("GET", f"/events?ticket={ticket}") as r:
        assert r.status_code == 200
    # the same ticket is spent; a second attempt is refused (403 is a normal
    # JSON body, not a stream, so read it directly)
    r = tmp_hub.client.get(f"/events?ticket={ticket}")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-ticket"


def test_events_ticket_expires(tmp_hub):
    ticket = _mint(tmp_hub)
    # Age the stored entry past its TTL instead of waiting 15s (no monkeypatched
    # clock — that recursed). The store is exposed on app.state for this.
    tmp_hub.app.state.event_tickets[ticket] = time.time() - 1
    r = tmp_hub.client.get(f"/events?ticket={ticket}")
    assert r.status_code == 403
    assert r.json()["code"] == "bad-ticket"


def test_events_ticket_is_not_a_credential_elsewhere(tmp_hub):
    """A ticket only buys the SSE stream. Presenting it on another route is not
    authentication — the header token is still required there."""
    ticket = _mint(tmp_hub)
    r = tmp_hub.client.get(f"/health?ticket={ticket}", headers={"authorization": ""})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"


def test_events_query_token_still_streams(tmp_hub):
    """Regression pin: the deprecated ?token= fallback keeps working, so an old
    client is not cut off. This is the behaviour RT-008 mitigates, not removes."""
    before = tmp_hub.client.get("/health").json()["deprecatedEventTokenUses"]
    with tmp_hub.client.stream("GET", f"/events?token={tmp_hub.config['token']}",
                               headers={"authorization": ""}) as r:
        assert r.status_code == 200
        assert "text/event-stream" in r.headers.get("content-type", "")
    after = tmp_hub.client.get("/health").json()["deprecatedEventTokenUses"]
    assert after == before + 1
    rejected = tmp_hub.client.get("/events?token=wrong", headers={"authorization": ""})
    assert rejected.status_code == 403
    assert tmp_hub.client.get("/health").json()["deprecatedEventTokenUses"] == after


def test_events_ticket_streams(tmp_hub):
    """The happy path: a fresh ticket opens the stream."""
    ticket = _mint(tmp_hub)
    with tmp_hub.client.stream("GET", f"/events?ticket={ticket}") as r:
        assert r.status_code == 200
        assert "text/event-stream" in r.headers.get("content-type", "")


def test_a_ticket_with_a_foreign_origin_is_refused(tmp_hub):
    """The header token is gone on this lane, so the Origin half of auth must
    still run — a ticket alone should not open the stream to any page."""
    ticket = _mint(tmp_hub)
    r = httpx.get(f"http://127.0.0.1:{tmp_hub.port}/events?ticket={ticket}",
                  headers={"origin": "https://evil.example"}, timeout=10.0)
    assert r.status_code == 403
    assert r.json()["code"] == "bad-origin"


def test_events_ticket_cannot_be_spent_twice_concurrently(tmp_hub):
    """Two streams started in the same instant: the pop under the lock means
    exactly one wins. Sequential reuse passes even when the pop is a get."""
    ticket = _mint(tmp_hub)
    barrier = threading.Barrier(2)
    seen: list[int] = []

    def hit() -> None:
        barrier.wait()
        # /events never ends on its own: take the status, then drop the read
        with httpx.stream("GET", f"http://127.0.0.1:{tmp_hub.port}/events?ticket={ticket}",
                          timeout=15.0) as r:
            seen.append(r.status_code)

    threads = [threading.Thread(target=hit) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)

    assert sorted(seen) == [200, 403], seen
