"""robots.txt: absent permits, unreadable refuses, cache is TTL'd."""

from __future__ import annotations

import urllib.error

import pytest

from scraper.core.budget import PAGE, Governor, Policy
from scraper.core.robots import ABSENT, ALLOW, DISALLOW, NO_RULE, UNREADABLE, Robots, parse_robots

HOST = "http://127.0.0.1:9"
PRIVATE = f"{HOST}/private/clip.mp4"
PUBLIC = f"{HOST}/clips/clip.mp4"


def make(fetch, **kwargs) -> Robots:
    return Robots(fetch=fetch, **kwargs)


def test_absent_robots_permits():
    def fetch(url, ua):
        raise http_error(url, 404)

    decision = make(fetch).decide(PRIVATE)
    assert decision.allowed is True
    assert decision.reason == ABSENT


def test_unreadable_robots_refuses_everything_under_it():
    for status in (401, 403, 500):
        decision = make(raising(status)).decide(PRIVATE)
        assert decision.allowed is False
        assert decision.reason.startswith(f"{UNREADABLE}:http-{status}")


def test_transport_failure_refuses():
    def fetch(url, ua):
        raise urllib.error.URLError("connection refused")

    decision = make(fetch).decide(PUBLIC)
    assert decision.allowed is False
    assert decision.reason == f"{UNREADABLE}:transport-failure"


def test_disallow_matches_and_uncovered_path_is_allowed():
    body = "User-agent: *\nDisallow: /private/\n"
    robots = make(lambda url, ua: (200, body))
    assert robots.decide(PRIVATE).reason == DISALLOW
    assert robots.can_fetch(PRIVATE) is False
    public = robots.decide(PUBLIC)
    assert public.allowed is True and public.reason == NO_RULE


def test_longer_allow_beats_shorter_disallow():
    body = "User-agent: *\nDisallow: /private/\nAllow: /private/free/\n"
    robots = make(lambda url, ua: (200, body))
    assert robots.decide(f"{HOST}/private/free/a.mp4").reason == ALLOW
    assert robots.decide(f"{HOST}/private/paid/a.mp4").reason == DISALLOW


def test_wildcard_and_anchor_syntax():
    body = "User-agent: *\nDisallow: /*.mp4$\n"
    robots = make(lambda url, ua: (200, body))
    assert robots.decide(f"{HOST}/a/b.mp4").reason == DISALLOW
    # Matching is on the path alone: a query string does not rescue a disallowed path.
    assert robots.decide(f"{HOST}/a/b.mp4?token=1").reason == DISALLOW
    assert robots.decide(f"{HOST}/a/b.mp4x").allowed is True  # the $ anchor holds


def test_most_specific_user_agent_group_wins():
    body = (
        "User-agent: *\nDisallow: /\n\n"
        "User-agent: AblieratedScraper\nAllow: /\nDisallow: /admin\n"
    )
    robots = make(lambda url, ua: (200, body))
    assert robots.decide(f"{HOST}/clips/a.mp4").allowed is True
    assert robots.decide(f"{HOST}/admin/x").reason == DISALLOW


def test_crawl_delay_and_sitemaps_are_reported():
    body = "User-agent: *\nCrawl-delay: 4.5\nDisallow:\nSitemap: http://127.0.0.1:9/sitemap.xml\n"
    robots = make(lambda url, ua: (200, body))
    assert robots.crawl_delay(PUBLIC) == pytest.approx(4.5)
    assert robots.sitemaps(PUBLIC) == ["http://127.0.0.1:9/sitemap.xml"]


def test_cache_honours_ttl_and_invalidate():
    clock = {"now": 0.0}
    calls = {"n": 0}

    def fetch(url, ua):
        calls["n"] += 1
        return 200, "User-agent: *\nDisallow: /private/\n"

    robots = Robots(fetch=fetch, ttl=60.0, clock=lambda: clock["now"])
    robots.can_fetch(PRIVATE)
    robots.can_fetch(PRIVATE)
    assert calls["n"] == 1
    clock["now"] = 61.0
    robots.can_fetch(PRIVATE)
    assert calls["n"] == 2
    robots.invalidate("127.0.0.1")
    robots.can_fetch(PRIVATE)
    assert calls["n"] == 3


def test_fetching_robots_costs_a_page_grant():
    governor = Governor(Policy(pages_per_min=2))
    robots = Robots(governor=governor, fetch=lambda url, ua: (200, "User-agent: *\nDisallow:\n"))
    robots.can_fetch(PUBLIC)
    assert governor.used("127.0.0.1", PAGE) == 1
    # The cached answer costs nothing: one fetch, one grant.
    robots.can_fetch(PRIVATE)
    assert governor.used("127.0.0.1", PAGE) == 1


def test_out_of_scope_host_never_reaches_the_fetcher():
    calls = {"n": 0}

    def fetch(url, ua):
        calls["n"] += 1
        return 200, ""

    robots = Robots(fetch=fetch)
    with pytest.raises(Exception) as refused:
        robots.can_fetch("https://third-party.example/private")
    assert type(refused.value).__name__ == "TargetDenied"
    assert calls["n"] == 0


def test_parse_robots_groups_share_rules():
    groups, sitemaps = parse_robots(
        "User-agent: A\nUser-agent: B\nDisallow: /x\n# comment\nSitemap: https://e/s.xml\n"
    )
    assert [g.agents for g in groups] == [["a", "b"]]
    assert sitemaps == ["https://e/s.xml"]
    assert groups[0].rules[0].path == "/x"


def http_error(url: str, status: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(url, status, "refused", None, None)  # type: ignore[arg-type]


def raising(status: int):
    def fetch(url, ua):
        raise http_error(url, status)

    return fetch



def test_robots_cache_is_scoped_to_scheme_host_and_port():
    calls = []

    def fetch(url, ua):
        calls.append(url)
        if ":1/" in url:
            return 200, "User-agent: *\nDisallow: /private/\n"
        return 200, "User-agent: *\nDisallow: /other/\n"

    robots = Robots(fetch=fetch)
    first = robots.decide("http://127.0.0.1:1/private/clip.mp4")
    second = robots.decide("http://127.0.0.1:2/private/clip.mp4")
    assert first.allowed is False
    assert second.allowed is True
    assert len(calls) == 2
    assert calls[0] != calls[1]

    # Host-wide invalidation still clears every origin on that host.
    robots.invalidate("127.0.0.1")
    robots.decide("http://127.0.0.1:1/private/clip.mp4")
    robots.decide("http://127.0.0.1:2/private/clip.mp4")
    assert len(calls) == 4
