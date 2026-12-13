"""Crawl plans: create, stage (held paused), release (queued), cancel."""

import httpx


def _create(client, name="sweep", targets=None):
    return client.post("/plans", json={
        "name": name,
        "targets": targets if targets is not None else [
            "https://example.invalid/a", "https://example.invalid/b"],
    })


def _items_for(tmp_hub, job_ids):
    return [item for job in job_ids for item in tmp_hub.db.list_items(job)]


def test_create_plan_needs_name_and_targets(tmp_hub):
    assert tmp_hub.client.post("/plans", json={"name": "", "targets": []}).status_code == 400
    assert tmp_hub.client.post("/plans", json={"name": "x", "targets": ["not a url"]}).status_code == 400


def test_create_plan_dedupes_and_keeps_only_http_urls(tmp_hub):
    r = _create(tmp_hub.client, targets=[
        "https://example.invalid/a", "https://example.invalid/a ", " junk ", "https://example.invalid/b"])
    assert r.status_code == 201
    plan = r.json()["plan"]
    assert plan["status"] == "draft"
    assert [t["url"] for t in plan["targets"]] == [
        "https://example.invalid/a", "https://example.invalid/b"]


def test_stage_holds_items_paused(tmp_hub):
    plan_id = _create(tmp_hub.client).json()["plan"]["planId"]
    r = tmp_hub.client.post(f"/plans/{plan_id}/stage")
    assert r.status_code == 200
    body = r.json()
    assert body["staged"] == 2
    assert body["plan"]["status"] == "staged"
    assert body["plan"]["counts"]["paused"] == 2
    items = _items_for(tmp_hub, body["plan"]["jobIds"])
    assert items and all(item["status"] == "paused" for item in items)
    # Staging twice is a conflict, not a second expansion.
    assert tmp_hub.client.post(f"/plans/{plan_id}/stage").status_code == 409


def test_release_unholds_items(tmp_hub):
    plan_id = _create(tmp_hub.client).json()["plan"]["planId"]
    tmp_hub.client.post(f"/plans/{plan_id}/stage")
    r = tmp_hub.client.post(f"/plans/{plan_id}/release")
    assert r.status_code == 200
    assert r.json()["released"] == 2
    assert r.json()["plan"]["status"] == "released"
    items = _items_for(tmp_hub, r.json()["plan"]["jobIds"])
    assert items and all(item["status"] != "paused" for item in items)


def test_cancel_stops_a_plan(tmp_hub):
    plan_id = _create(tmp_hub.client).json()["plan"]["planId"]
    tmp_hub.client.post(f"/plans/{plan_id}/stage")
    r = tmp_hub.client.post(f"/plans/{plan_id}/cancel")
    assert r.status_code == 200
    assert r.json()["plan"]["status"] == "cancelled"
    items = _items_for(tmp_hub, r.json()["plan"]["jobIds"])
    assert items and all(item["status"] == "cancelled" for item in items)
    assert tmp_hub.client.post(f"/plans/{plan_id}/cancel").status_code == 409


def test_plan_routes_need_auth(tmp_hub):
    with httpx.Client(base_url=str(tmp_hub.client.base_url), timeout=10.0) as anon:
        assert anon.get("/plans").status_code in (401, 403)
        assert anon.get("/plans/plan-nope").status_code in (401, 403, 404)