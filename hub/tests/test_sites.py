"""Site-aware crawl plans: catalog, parameter validation, discovery → draft → stage."""

import httpx
import pytest

from hub import sites


def _item(url, **extra):
    item = {"itemId": "x", "url": url, "namingHint": None, "referer": None,
            "pageUrl": None, "metadata": {}, "kind": "video"}
    item.update(extra)
    return item


# --- pure unit tests --------------------------------------------------------


def test_pmv_slugs_accepts_urls_and_bare_slugs():
    assert sites._pmv_slugs([
        "https://www.pmvhaven.com/video/abcdef",
        "pmvhaven.com/stream/ghijkl",
        "mnopqr",
        "  ",
        "junk with spaces",
    ]) == ["abcdef", "ghijkl", "mnopqr"]


def test_pmv_slugs_dedupes_case_insensitively():
    assert sites._pmv_slugs(["Abc123", "abc123", "https://x/video/ABC123"]) == ["Abc123"]


def test_pmv_slugs_caps_at_fifty():
    assert len(sites._pmv_slugs([f"slug{i}" for i in range(80)])) == 50


_PAYLOAD_720P = (
    '"https:\\u002F\\u002Fpmvhavencloud.s3.eu-west-par.io.cloud.ovh.net'
    '\\u002F66903b225016b7d6451febe3\\u002F68fcffe5b99aaf24a4c0973d_720p.m3u8"'
)


def test_pmv_leaf_extraction_from_payload():
    leaf = sites._pmv_leaf_for_quality(_PAYLOAD_720P, "720p")
    assert leaf == ("https://pmvhavencloud.s3.eu-west-par.io.cloud.ovh.net"
                    "/66903b225016b7d6451febe3/68fcffe5b99aaf24a4c0973d_720p.m3u8")
    assert sites._pmv_leaf_for_quality(_PAYLOAD_720P, "360p") is None
    assert sites._pmv_leaf_for_quality("nothing here", "720p") is None


def test_discover_pmvhaven_quality_maps_leaf(monkeypatch):
    class FakePull:
        DEFAULT_DELAY = 0.0

        @staticmethod
        def pull_pmvhaven(limit, delay, slugs=None):
            return [_item(
                "https://pmvhavencloud.s3.eu-west-par.io.cloud.ovh.net/66903b225016b7d6451febe3/x.mp4",
                pageUrl="https://pmvhaven.com/stream/slug-1",
                namingHint="x")]

    monkeypatch.setattr(sites, "_load_pull", lambda: FakePull)
    monkeypatch.setattr(sites, "_pmv_fetch_page", lambda url: _PAYLOAD_720P)
    items = sites.discover("pmvhaven", {"limit": 1, "quality": "720p"})
    assert items[0]["url"].endswith("68fcffe5b99aaf24a4c0973d_720p.m3u8")
    assert "720p" in items[0]["namingHint"]

    monkeypatch.setattr(sites, "_pmv_fetch_page", lambda url: "no leaves here")
    items = sites.discover("pmvhaven", {"limit": 1, "quality": "360p"})
    assert items[0]["url"].endswith("x.mp4")


def test_validate_params_unknown_site():
    with pytest.raises(ValueError):
        sites.validate_params("nope", {})


def test_validate_params_clamps_ints_and_defaults():
    assert sites.validate_params("pmvhaven", {"limit": 999})["limit"] == 50
    assert sites.validate_params("pmvhaven", {})["limit"] == 10
    assert sites.validate_params("pmvhaven", {"limit": "not-a-number"})["limit"] == 10
    assert sites.validate_params("pmvhaven", {"limit": -5})["limit"] == 1


def test_validate_params_choice_and_bool():
    with pytest.raises(ValueError):
        sites.validate_params("pmvhaven", {"quality": "4k"})
    assert sites.validate_params("pmvhaven", {"quality": "1080P"})["quality"] == "1080p"
    assert sites.validate_params("sexcom", {"includeWebp": "true"})["includeWebp"] is True
    assert sites.validate_params("sexcom", {})["includeWebp"] is False


def test_validate_params_list_dedupe_and_default():
    params = sites.validate_params("redgifs", {"search": [" armpits ", "armpits", "tits"]})
    assert params["search"] == ["armpits", "tits"]
    assert sites.validate_params("sexcom", {"seeds": ""})["seeds"] == [
        "https://www.sex.com/en/gifs"]
    assert len(sites.validate_params(
        "redgifs", {"search": [f"term{i}" for i in range(30)]})["search"]) == 20


def test_catalog_lists_the_three_ready_sites():
    assert [site["id"] for site in sites.catalog()] == ["pmvhaven", "redgifs", "sexcom"]


def test_surveyed_is_display_only_and_non_empty():
    assert sites.surveyed()


# --- endpoint tests ---------------------------------------------------------


def test_get_sites_lists_catalog_and_surveyed(tmp_hub):
    r = tmp_hub.client.get("/sites")
    assert r.status_code == 200
    body = r.json()
    assert {s["id"] for s in body["sites"]} == {"pmvhaven", "redgifs", "sexcom"}
    assert body["surveyed"]


def test_site_plan_unknown_site_is_400(tmp_hub):
    r = tmp_hub.client.post("/plans/site", json={"site": "nope", "params": {}})
    assert r.status_code == 400
    assert r.json()["error"] == "bad-request"


def test_site_plan_invalid_choice_is_400(tmp_hub):
    r = tmp_hub.client.post("/plans/site", json={"site": "pmvhaven", "params": {"quality": "4k"}})
    assert r.status_code == 400


def test_site_plan_happy_path_stages_with_metadata(tmp_hub, monkeypatch):
    seen = {}

    def fake_discover(site_id, params):
        seen[site_id] = params
        return [
            _item("https://video.pmvhaven.com/x/file1.mp4",
                  namingHint="pmvhaven file1",
                  referer="https://www.pmvhaven.com/",
                  pageUrl="https://www.pmvhaven.com/video/aaaa1111",
                  metadata={"site": "pmvhaven", "title": "one"}),
            _item("https://video.pmvhaven.com/x/file2.mp4",
                  metadata={"site": "pmvhaven", "title": "two"}),
        ]

    monkeypatch.setattr(sites, "discover", fake_discover)
    r = tmp_hub.client.post("/plans/site", json={"site": "pmvhaven", "params": {"limit": 2}})
    assert r.status_code == 201, r.text
    assert seen["pmvhaven"]["limit"] == 2
    body = r.json()
    assert body["discovered"] == 2
    plan = body["plan"]
    assert plan["status"] == "draft"
    targets = plan["targets"]
    assert [t["url"] for t in targets] == [
        "https://video.pmvhaven.com/x/file1.mp4",
        "https://video.pmvhaven.com/x/file2.mp4"]
    assert targets[0]["metadata"]["site"] == "pmvhaven"
    assert targets[0]["referer"] == "https://www.pmvhaven.com/"

    staged = tmp_hub.client.post(f"/plans/{plan['planId']}/stage")
    assert staged.status_code == 200
    items = [i for job in staged.json()["plan"]["jobIds"] for i in tmp_hub.db.list_items(job)]
    assert len(items) == 2
    assert all(item["status"] == "paused" for item in items)
    assert items[0]["metadata"]["title"] == "one"
    assert items[0]["referer"] == "https://www.pmvhaven.com/"

    released = tmp_hub.client.post(f"/plans/{plan['planId']}/release")
    assert released.status_code == 200
    items = [i for job in released.json()["plan"]["jobIds"] for i in tmp_hub.db.list_items(job)]
    assert all(item["status"] != "paused" for item in items)


def test_site_plan_empty_discovery_is_422(tmp_hub, monkeypatch):
    monkeypatch.setattr(sites, "discover", lambda site_id, params: [])
    r = tmp_hub.client.post("/plans/site", json={
        "site": "redgifs", "params": {"search": ["zzz"], "limit": 1}})
    assert r.status_code == 422
    assert r.json()["error"] == "nothing-discovered"


def test_site_plan_discover_failure_is_502(tmp_hub, monkeypatch):
    def boom(site_id, params):
        raise RuntimeError("adapter exploded")

    monkeypatch.setattr(sites, "discover", boom)
    r = tmp_hub.client.post("/plans/site", json={"site": "sexcom", "params": {"limit": 1}})
    assert r.status_code == 502
    assert r.json()["error"] == "discovery-failed"


def test_site_routes_need_auth(tmp_hub):
    with httpx.Client(base_url=str(tmp_hub.client.base_url), timeout=10.0) as anon:
        assert anon.get("/sites").status_code in (401, 403)
        assert anon.post("/plans/site", json={"site": "pmvhaven"}).status_code in (401, 403)