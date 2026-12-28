"""API reflection: GET-only replay, session attached, every replay metered.

Discrimination tests here: (a) a recorded POST is named-and-skipped — the
server must never see it; (b) the governor's refusal costs zero requests;
(c) the replay carries the site's own cookie. All against the loopback router.
"""

from __future__ import annotations

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import PAGE, BudgetExhausted, Governor, Policy
from scraper.detectors import ApiReflector, RecordedRequest
from scraper.detectors.api_reflector import ReflectResponse
from scraper.session.bank import SessionBank
from scraper.session.rider import SessionRider
from scraper.testing import make_targets

API_BODY = '{"playlist": "https://cdn.test/hls/master.m3u8", "poster": "/p.jpg"}'


def _router() -> Router:
    return Router(
        routes={
            "/api/media": Response(200, API_BODY.encode(), {"Content-Type": "application/json"}),
            "/direct/clip.mp4": Response(200, b"v" * 900, {"Content-Type": "video/mp4"}),
            "/api/like": Response(200, b"ok"),
        }
    )


def _rider() -> SessionRider:
    bank = SessionBank()
    bank.put("127.0.0.1", [{"name": "sess", "value": "s3cret", "domain": "127.0.0.1"}])
    return SessionRider(bank=bank, targets=make_targets())


def test_replayed_json_confesses_the_playlist_it_returned():
    router = _router()
    with serve(router) as server:
        reflector = ApiReflector(targets=make_targets(), rider=_rider())
        findings = reflector.reflect(
            [RecordedRequest(url=server.url_for("/api/media"))], server.url_for("/watch")
        )
    urls = {f.url for f in findings}
    assert "https://cdn.test/hls/master.m3u8" in urls
    assert router.count("/api/media") == 1


def test_a_replayed_media_url_is_itself_a_finding():
    router = _router()
    with serve(router) as server:
        reflector = ApiReflector(targets=make_targets())
        findings = reflector.reflect(
            [RecordedRequest(url=server.url_for("/direct/clip.mp4"))], server.url_for("/watch")
        )
    assert [(f.url, f.kind) for f in findings] == [(server.url_for("/direct/clip.mp4"), "video")]


def test_a_recorded_post_is_named_and_skipped_never_sent():
    router = _router()
    with serve(router) as server:
        reflector = ApiReflector(targets=make_targets())
        reflector.reflect(
            [
                RecordedRequest(url=server.url_for("/api/like"), method="POST"),
                RecordedRequest(url=server.url_for("/api/media")),
            ],
            server.url_for("/watch"),
        )
    assert router.count("/api/like") == 0
    assert router.count("/api/media") == 1


def test_the_replay_wears_the_sites_own_cookie():
    router = _router()
    seen: list[tuple[tuple[str, str], ...]] = []

    def spy(url: str, headers: tuple[tuple[str, str], ...]):
        from scraper.detectors.api_reflector import _urllib_transport

        seen.append(headers)
        return _urllib_transport(url, headers)

    with serve(router) as server:
        reflector = ApiReflector(targets=make_targets(), rider=_rider(), transport=spy)
        reflector.reflect(
            [RecordedRequest(url=server.url_for("/api/media"))], server.url_for("/watch")
        )
    assert seen and dict(seen[0]).get("Cookie") == "sess=s3cret"


def test_the_page_grant_is_taken_before_the_replay():
    router = _router()
    reflector = ApiReflector(
        targets=make_targets(), governor=Governor(Policy(pages_per_min=0))
    )
    with serve(router) as server:
        with pytest.raises(BudgetExhausted):
            reflector.reflect(
                [RecordedRequest(url=server.url_for("/api/media"))], server.url_for("/watch")
            )
    assert router.count() == 0
    assert reflector.governor.used("127.0.0.1", PAGE) == 0


def test_a_record_outside_the_allowlist_stops_before_anything_is_sent():
    router = _router()
    reflector = ApiReflector(targets=make_targets())
    with pytest.raises(Exception) as refused:
        reflector.reflect(
            [RecordedRequest(url="https://elsewhere.example/api/media")],
            "http://127.0.0.1/watch",
        )
    assert refused.value.__class__.__name__ == "TargetDenied"
    assert router.count() == 0



def test_replay_referer_does_not_depend_on_a_cookie_rider():
    seen = []

    def transport(url, headers):
        seen.append((url, headers))
        return ReflectResponse(200, "video/mp4", b"\x00\x00\x00\x18ftypmp4")

    reflector = ApiReflector(targets=make_targets(), transport=transport)
    findings = reflector.reflect(
        [RecordedRequest(url="http://127.0.0.1:9/direct/clip.mp4")],
        "http://127.0.0.1:9/watch/9",
    )
    assert dict(seen[0][1])["Referer"] == "http://127.0.0.1:9/watch/9"
    assert [finding.kind for finding in findings] == ["video"]


def test_html_under_a_media_suffix_is_not_accepted_as_video():
    reflector = ApiReflector(
        targets=make_targets(),
        transport=lambda _url, _headers: ReflectResponse(200, "text/html", b"<html>no media</html>"),
    )
    assert reflector.reflect(
        [RecordedRequest(url="http://127.0.0.1:9/direct/clip.mp4")],
        "http://127.0.0.1:9/watch/9",
    ) == []


def test_dash_xml_playlist_is_validated_as_a_playlist_not_rejected_as_markup():
    reflector = ApiReflector(
        targets=make_targets(),
        transport=lambda _url, _headers: ReflectResponse(
            200, "application/dash+xml", b"<?xml version=\"1.0\"?><MPD></MPD>"),
    )
    findings = reflector.reflect(
        [RecordedRequest(url="http://127.0.0.1:9/manifest.mpd")],
        "http://127.0.0.1:9/watch/9",
    )
    assert [finding.kind for finding in findings] == ["playlist"]
