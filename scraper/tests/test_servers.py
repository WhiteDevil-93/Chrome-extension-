"""The loopback fixtures themselves, and robots.txt over real HTTP."""

from __future__ import annotations

import urllib.error
import urllib.request

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import PAGE, Governor, Policy
from scraper.core.robots import DISALLOW, Robots


def get(url: str, headers: dict[str, str] | None = None):
    request = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(request, timeout=5) as response:
        return int(response.status), response.read(), dict(response.headers)


def test_gallery_route_answers_and_is_counted():
    router = Router(routes={"/gallery": Response(200, b"<html>two clips</html>")})
    with serve(router) as server:
        status, body, _ = get(server.url_for("/gallery"))
        assert status == 200
        assert b"two clips" in body
        assert router.count("/gallery") == 1
        assert router.count() == 1


def test_media_host_answers_head_and_byte_ranges():
    payload = bytes(range(256)) * 160  # 40960 bytes
    router = Router(routes={"/clip.mp4": Response(200, payload)})
    with serve(router) as server:
        request = urllib.request.Request(server.url_for("/clip.mp4"), method="HEAD")
        with urllib.request.urlopen(request, timeout=5) as head:
            assert int(head.status) == 200
            assert int(head.headers["Content-Length"]) == len(payload)
            assert head.read() == b""
        status, body, headers = get(server.url_for("/clip.mp4"), {"Range": "bytes=0-16383"})
        assert status == 206
        assert len(body) == 16 * 1024
        assert headers["Content-Range"] == f"bytes 0-16383/{len(payload)}"


def test_soft404_generator_returns_200_with_a_fixed_size_body():
    router = Router(catch_all=Response(200, b"no such clip" * 7))
    with serve(router) as server:
        sizes = set()
        for index in range(5):
            status, body, _ = get(server.url_for(f"/missing-{index}.mp4"))
            sizes.add(len(body))
        assert status == 200
        # Every miss is a 200 of the identical length — what the learner exists to spot.
        assert sizes == {len(b"no such clip" * 7)}
        assert router.count() == 5


def test_rate_limit_mode_sends_retry_after():
    router = Router(routes={"/a": Response(200, b"a")})
    router.rate_limited = True
    with serve(router) as server:
        with pytest.raises(urllib.error.HTTPError) as refused:
            get(server.url_for("/a"))
        assert refused.value.code == 429
        assert refused.value.headers["Retry-After"] == "7"


def test_robots_is_read_over_real_loopback_http():
    router = Router(routes={"/robots.txt": Response(200, b"User-agent: *\nDisallow: /private/\n")})
    governor = Governor(Policy(pages_per_min=5))
    with serve(router) as server:
        robots = Robots(governor=governor, targets=None)
        assert robots.decide(server.url_for("/private/a.mp4")).reason == DISALLOW
        assert robots.can_fetch(server.url_for("/public/a.mp4")) is True
        assert router.count("/robots.txt") == 1
        assert governor.used(server.host, PAGE) == 1


def test_unreadable_robots_over_http_fails_closed():
    router = Router(routes={"/robots.txt": Response(403, b"forbidden")})
    with serve(router) as server:
        decision = Robots().decide(server.url_for("/anything"))
        assert decision.allowed is False
        assert decision.reason.startswith("robots-unreadable")
