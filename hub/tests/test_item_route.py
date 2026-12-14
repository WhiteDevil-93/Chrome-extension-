"""RT-REPLAY — /item answers the stamped facts about one row.

Why a route and not an extension of /items/state: that endpoint is the
extension's reconcile lane and answers the event shape, which has no route, no
request stamp and no pageUrl — the three columns RT-ROUTE and RT-STAMP exist to
keep and the three `hub replay` exists to show. `hub attempts` counts tries; it
cannot say what went out on this one.

The RT-API failure is the one this file is written against: /api/jobs shipped as
a field whitelist and silently omitted four columns the console was already
reading, so the UI could never fill and the tests stayed green because they fed
themselves. So the control here is a real enqueued row with real stamps, and the
assertion is on the field list, not on the dict's size.
"""

import pytest


def _enqueue(tmp_hub, item_id, url=None, **fields):
    item = {"itemId": item_id, "url": url or f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}", "items": [item]})
    assert response.status_code == 200, response.text
    assert response.json().get("duplicate") is False


def test_item_answers_the_stamped_fields(tmp_hub):
    """Control first: the row exists with all four stamps written through the
    same calls a lane uses, then the route has to hand them back."""
    _enqueue(tmp_hub, "rp-1", pageUrl="https://site.test/watch/1")
    tmp_hub.db.update_item("rp-1", route="socks5h://127.0.0.1:9150",
                           proxy="socks5h://127.0.0.1:9150",
                           referer="https://site.test/watch/1")
    tmp_hub.db.stamp_request("rp-1", {"User-Agent": "Mozilla/5.0 test",
                                      "Referer": "https://site.test/watch/1"})
    body = tmp_hub.client.get("/item", params={"itemId": "rp-1"}).json()
    assert body["itemId"] == "rp-1"
    assert body["status"] == "queued"
    assert body["lane"], body
    assert body["route"] == "socks5h://127.0.0.1:9150", body
    assert body["proxy"] == "socks5h://127.0.0.1:9150", body
    assert body["pageUrl"] == "https://site.test/watch/1", body
    assert body["request"]["User-Agent"] == "Mozilla/5.0 test", body
    # Scalars the card prints: a NULL here means the route invented a default.
    assert body["bytesDone"] == 0
    assert body["retryAttempt"] == 0


def test_item_says_the_stamp_is_absent_rather_than_defaulting(tmp_hub):
    """A row that predates RT-STAMP must read as absent, not as 'home' or '{}'.

    The CLI prints "not stamped"/"no request recorded" off exactly this NULL, so
    a route that coerced it to a default would tell the operator the hub knew the
    hop when it did not.
    """
    _enqueue(tmp_hub, "rp-bare")
    body = tmp_hub.client.get("/item", params={"itemId": "rp-bare"}).json()
    assert body["route"] is None
    assert body["request"] is None
    assert body["pageUrl"] is None
    assert "route" in body and "request" in body and "pageUrl" in body


def test_item_never_answers_the_sealed_input(tmp_hub):
    """Cookies and headers stay out of the response, and the stamp never carried
    the credential anyway (RT-STAMP drops Cookie/Authorization/X-API-Key)."""
    _enqueue(tmp_hub, "rp-jar")
    tmp_hub.db.update_item("rp-jar", cookies={"sid": "s-3cret"},
                           headers={"Accept": "*/*"})
    tmp_hub.db.stamp_request("rp-jar", {"User-Agent": "UA", "Cookie": "sid=s-3cret"})
    body = tmp_hub.client.get("/item", params={"itemId": "rp-jar"}).json()
    assert "cookies" not in body and "headers" not in body, sorted(body)
    assert "s-3cret" not in " ".join(str(v) for v in body.values()), body


def test_item_requires_the_token(tmp_hub):
    response = tmp_hub.client.get("/item", params={"itemId": "nope"},
                                  headers={"authorization": "Bearer wrong"})
    assert response.status_code in (401, 403), response.text


def test_item_refuses_an_id_that_is_not_there(tmp_hub):
    """Not-found is a different action from no-token: the id came from a stale
    console row, so `hub replay` exits 6 and says try `hub tail`."""
    _enqueue(tmp_hub, "rp-here")
    response = tmp_hub.client.get("/item", params={"itemId": "rp-gone"})
    assert response.status_code == 404
    # The house convention (error_body): `error` is the generic class, `code` the
    # specific reason — which is exactly what /health answers to a bare shell.
    assert response.json()["error"] == "not-found"
    assert response.json()["code"] == "item-unknown"


def test_item_demands_an_id(tmp_hub):
    """Without this the route would answer for itemId NULL — a 200 and a card of
    question marks, which reads like an empty row rather than a missing argument."""
    response = tmp_hub.client.get("/item")
    assert response.status_code == 400
    assert response.json()["error"] == "bad-request"
    assert response.json()["code"] == "itemId required"
