"""Prober: two cheap stages, metered before they are sent, with a soft-404 memory.

The discrimination tests here are (a) the soft-404 learner — a host that answers
every path with a 200 of one fixed size must stop looking alive to us on the
third identical answer, or enumeration never terminates on a generator site —
and (b) the governor refusing a probe before a byte is sent.
"""

from __future__ import annotations

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import BYTES, PROBE, BudgetExhausted, Governor, Policy
from scraper.core.targets import TargetDenied
from scraper.enumeration.prober import (
    EMPTY,
    GENERATOR_TEMPLATE,
    HEAD_LENGTH,
    HOTLINK_REFUSED,
    NOT_FOUND,
    PROBE_SIZE,
    RANGE_206,
    RATE_LIMITED,
    REAL_404,
    SOFT_404,
    TRANSPORT_ERROR,
    Prober,
    ProbeResponse,
    Soft404Learner,
    http_transport,
    is_media_type,
)
from scraper.testing import make_targets

OFF_ALLOWLIST = "https://elsewhere.example/media/100.mp4"
NOWHERE = "http://127.0.0.1:9/media/100.mp4"


def test_a_declared_length_settles_a_candidate_without_reading_the_file():
    routes = {"/media/100.mp4": Response(200, b"x" * 4096, {"Content-Type": "video/mp4"})}
    router = Router(routes=routes)
    with serve(router) as server:
        result = Prober(targets=make_targets()).probe(server.url_for("/media/100.mp4"))
    assert (result.alive, result.strategy, result.size) == (True, HEAD_LENGTH, 4096)
    assert router.count() == 1


def test_a_head_that_declares_nothing_is_answered_by_one_ranged_read():
    routes = {"/media/100.mp4": Response(200, b"y" * 4096, {"Content-Type": "video/mp4"})}
    router = Router(routes=routes)
    sent: list[tuple[str, list[tuple[str, str]]]] = []

    def transport(url: str, method: str, headers: list[tuple[str, str]]) -> ProbeResponse:
        sent.append((method, headers))
        if method == "HEAD":
            return ProbeResponse(status=200, content_length=None)
        return http_transport(url, method, headers)

    with serve(router) as server:
        prober = Prober(targets=make_targets(), transport=transport)
        result = prober.probe(server.url_for("/media/100.mp4"))
    assert (result.alive, result.strategy, result.size) == (True, RANGE_206, 4096)
    assert [method for method, _ in sent] == ["HEAD", "GET"]
    assert dict(sent[1][1])["Range"] == f"bytes=0-{PROBE_SIZE - 1}"
    assert router.count() == 1


def test_a_generator_that_says_yes_to_everything_is_learned_by_the_third_answer():
    router = Router(catch_all=Response(200, b"no such clip" * 7))
    prober = Prober(targets=make_targets())
    with serve(router) as server:
        url = server.url_for("/media/{n}.mp4")
        first = prober.probe(url.format(n=1))
        second = prober.probe(url.format(n=2))
        third = prober.probe(url.format(n=3))
    assert (first.alive, first.strategy) == (True, HEAD_LENGTH)
    assert (second.alive, second.strategy) == (True, HEAD_LENGTH)
    assert (third.alive, third.strategy, third.soft404) == (False, SOFT_404, GENERATOR_TEMPLATE)
    assert router.count() == 3


def test_a_real_not_found_page_is_not_mistaken_for_a_generator():
    router = Router(catch_all=Response(404, b"gone"))
    with serve(router) as server:
        result = Prober(targets=make_targets()).probe(server.url_for("/media/404.mp4"))
    assert (result.alive, result.strategy) == (False, NOT_FOUND)


def test_a_hotlink_refusal_is_named_as_one():
    routes = {"/media/100.mp4": Response(403, b"no")}
    router = Router(routes=routes)
    with serve(router) as server:
        result = Prober(targets=make_targets()).probe(server.url_for("/media/100.mp4"))
    assert (result.alive, result.strategy) == (False, HOTLINK_REFUSED)


def test_a_429_stops_with_its_retry_after_rather_than_a_retry():
    router = Router(catch_all=Response(404, b"gone"))
    router.rate_limited = True
    with serve(router) as server:
        result = Prober(targets=make_targets()).probe(server.url_for("/media/100.mp4"))
    assert (result.alive, result.strategy, result.retry_after) == (False, RATE_LIMITED, 7)
    assert router.count() == 1


def test_a_transport_failure_is_named_rather_than_left_alive():
    prober = Prober(targets=make_targets(), transport=lambda url, method, headers: ProbeResponse(0))
    assert prober.probe(NOWHERE).strategy == TRANSPORT_ERROR


def test_a_response_that_promises_nothing_at_all_is_empty():
    calls = {"n": 0}

    def transport(url: str, method: str, headers: list[tuple[str, str]]) -> ProbeResponse:
        calls["n"] += 1
        return ProbeResponse(status=200, content_length=0, body_len=0)

    result = Prober(targets=make_targets(), transport=transport).probe(NOWHERE)
    assert (result.alive, result.strategy, calls["n"]) == (False, EMPTY, 2)


def test_the_probe_grant_is_taken_before_the_request():
    router = Router(catch_all=Response(404, b"gone"))
    prober = Prober(governor=Governor(Policy(probes_per_day=0)), targets=make_targets())
    with serve(router) as server:
        with pytest.raises(BudgetExhausted):
            prober.probe(server.url_for("/media/100.mp4"))
    assert router.count() == 0


def test_the_bytes_grant_is_taken_before_the_ranged_read():
    router = Router(catch_all=Response(200, b"z" * 5000, {"Content-Type": "video/mp4"}))
    governor = Governor(Policy(probes_per_day=10, bytes_per_day=PROBE_SIZE - 1))
    prober = Prober(
        governor=governor,
        targets=make_targets(),
        transport=lambda url, method, headers: ProbeResponse(200, content_length=None),
    )
    with serve(router) as server:
        with pytest.raises(BudgetExhausted) as refused:
            prober.probe(server.url_for("/media/100.mp4"))
    assert refused.value.kind == BYTES
    assert router.count() == 0
    assert governor.used("127.0.0.1", PROBE) == 1
    assert governor.used("127.0.0.1", BYTES) == 0


def test_a_host_outside_the_allowlist_is_refused_before_anything_is_sent():
    prober = Prober(targets=make_targets())
    with pytest.raises(TargetDenied):
        prober.probe(OFF_ALLOWLIST)


def test_the_learner_samples_only_responses_it_does_not_believe():
    learner = Soft404Learner()
    assert learner.observe("h.test", 84) is None
    assert learner.observe("h.test", 84) is None
    assert learner.observe("h.test", 84) == GENERATOR_TEMPLATE
    assert learner.template_length("h.test") == 84
    assert learner.is_soft("h.test", 200, 84) is True
    assert learner.is_soft("h.test", 200, 99) is False
    assert learner.is_soft("elsewhere.test", 200, 84) is False


def test_a_media_content_type_cannot_pollute_its_own_host():
    learner = Soft404Learner()
    for _ in range(5):
        assert learner.observe("cdn.test", 1024, "video/mp4") is None
    assert learner.template_length("cdn.test") is None
    assert learner.observe("cdn.test", None) is None


def test_varied_lengths_are_a_real_404_page_not_a_template():
    learner = Soft404Learner()
    learner.observe("h.test", 84)
    learner.observe("h.test", 90)
    assert learner.observe("h.test", 96) == REAL_404
    assert learner.template_length("h.test") is None
    assert learner.is_soft("h.test", 200, 84) is False


def test_a_learned_template_is_sticky():
    learner = Soft404Learner()
    for length in (84, 84, 84):
        learner.observe("h.test", length)
    learner.observe("h.test", 999)
    assert learner.verdict("h.test") == GENERATOR_TEMPLATE
    assert learner.template_length("h.test") == 84


def test_a_short_partial_range_is_not_compared_against_a_full_page():
    learner = Soft404Learner()
    for _ in range(3):
        learner.observe("h.test", 84)
    assert learner.is_soft("h.test", 206, 84) is True
    assert learner.is_soft("h.test", 206, PROBE_SIZE) is False
    assert learner.is_soft("h.test", 404, 84) is False


def test_only_media_content_types_are_believed():
    assert is_media_type("video/mp4") is True
    assert is_media_type("audio/mpeg; codecs=mp3") is True
    assert is_media_type("application/vnd.apple.mpegurl") is True
    assert is_media_type("application/octet-stream") is True
    assert is_media_type("text/html") is False
    assert is_media_type("") is False
