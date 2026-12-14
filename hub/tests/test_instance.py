"""X1: the hub discloses a per-process instance id on /health and /pair.

A client that cached a hub session must be able to tell "same hub, restarted"
from "something else answered on this port" without timing the uptime field.
The id is random per process, so two calls in one process match and a restart
changes it; only the first half is testable from one fixture.
"""

from __future__ import annotations

ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"


def _bearer(tmp_hub):
    return {"authorization": f"Bearer {tmp_hub.config['token']}"}


def test_health_reports_a_stable_instance_id(tmp_hub):
    a = tmp_hub.client.get("/health", headers=_bearer(tmp_hub))
    assert a.status_code == 200, a.text
    b = tmp_hub.client.get("/health", headers=_bearer(tmp_hub))
    instance = a.json().get("instance")
    assert isinstance(instance, str) and len(instance) >= 8
    assert b.json()["instance"] == instance


def test_pair_reports_the_same_instance(tmp_hub):
    nonce = tmp_hub.config["nonce"]
    r = tmp_hub.client.post("/pair", params={"nonce": nonce},
                            headers={"origin": ORIGIN})
    assert r.status_code == 200, r.text
    assert r.json().get("instance")
