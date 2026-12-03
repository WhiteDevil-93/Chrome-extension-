"""Range discipline: 206 or refuse, and the host's own numbers obeyed.

Three claims, each with a test that fails if the rule is dropped:

* **206-or-refuse** — a host that answers a ranged GET with ``200`` and the
  whole body is refused even though the status is a success. Without the rule a
  900 MB "yes" costs 900 MB;
* **``Retry-After`` is obeyed before the socket** — after a 429 the next attempt
  is refused with the *request counter unchanged*, which is the only way to tell
  "we backed off" from "we backed off and asked again anyway";
* **backoff is jittered, capped and reproducible** — the injected RNG is what
  makes a jitter rule testable at all, so the test asserts the exact sequence
  two different RNGs produce.

The live server is used where the claim is about a real exchange (the request
really carried a ``Range``, the 429 really carried its header); an injected
transport is used where the claim is about a shape the fixture cannot produce
(a ``200`` with a 900 MB body).
"""

from __future__ import annotations

import pytest
from _servers import Response, Router, serve

from scraper.core.budget import Governor, Policy
from scraper.core.targets import TargetDenied
from scraper.posture.range_discipline import (
    ALIVE,
    FULL_BODY,
    RATE_LIMITED,
    RETRY_WINDOW,
    Pacer,
    RangeDiscipline,
    RangeResponse,
    retry_after_seconds,
)
from scraper.testing import DEV_OPTIN  # noqa: F401 - re-exported for the fixture


class Recorder:
    """A transport that records what it was asked for and replies from a list."""

    def __init__(self, *responses: RangeResponse) -> None:
        self.responses = list(responses)
        self.sent: list[tuple[str, dict[str, str], int]] = []

    def __call__(self, url: str, headers: list[tuple[str, str]], window: int) -> RangeResponse:
        self.sent.append((url, {key.lower(): value for key, value in headers}, window))
        return self.responses[min(len(self.sent) - 1, len(self.responses) - 1)]


# -- 206-or-refuse ----------------------------------------------------------


def test_a_ranged_request_receives_a_206_and_the_size_is_the_whole_file(targets_cfg):
    """The end-to-end form: the fixture server really did answer a Range request.

    The size that comes back is the file's, read out of ``Content-Range`` — not
    the probe window's, which is the number a naive reader would report.
    """
    body = b"x" * 40_000
    routes = {"/clip.mp4": Response(200, body, {"Content-Type": "video/mp4"})}
    with serve(Router(routes=routes)) as srv:
        discipline = RangeDiscipline(targets_cfg)
        verdict = discipline.validate(srv.url_for("/clip.mp4"))

    assert verdict.alive is True
    assert verdict.reason == ALIVE
    assert verdict.size == 40_000


def test_a_full_body_success_is_refused_even_though_the_status_is_a_win(targets_cfg):
    """A host that ignores Range gets a no, because a yes would have cost the file."""
    transport = Recorder(
        RangeResponse(status=200, content_length=900_000_000, body_len=900_000_000)
    )
    discipline = RangeDiscipline(targets_cfg, transport=transport, window=1024)
    verdict = discipline.validate("http://127.0.0.1:9/clip.mp4")

    assert verdict.alive is False
    assert verdict.reason == FULL_BODY
    # The declared length is still recorded: it is the price of believing them.
    assert verdict.size == 900_000_000


def test_the_window_is_asked_for_in_the_request(targets_cfg):
    """The discipline is in the header; a missing Range is a full download."""
    transport = Recorder(RangeResponse(status=206, content_range="bytes 0-511/4096"))
    RangeDiscipline(targets_cfg, transport=transport, window=512).validate(
        "http://127.0.0.1:9/clip.mp4"
    )

    _url, headers, _window = transport.sent[0]
    assert headers["range"] == "bytes=0-511"


def test_content_range_total_beats_the_window_length(targets_cfg):
    """A 206's Content-Length is the window. Reporting it as the file size is a lie."""
    transport = Recorder(
        RangeResponse(
            status=206, content_length=1024, body_len=1024, content_range="bytes 0-1023/987654"
        )
    )
    verdict = RangeDiscipline(
        targets_cfg, transport=transport, window=1024
    ).validate(
        "http://127.0.0.1:9/clip.mp4"
    )
    assert verdict.alive is True and verdict.size == 987654


# -- Retry-After ------------------------------------------------------------


def test_a_429_blocks_the_host_and_the_next_attempt_sends_nothing(targets_cfg, clock):
    """The number in the header is the number we keep, and the counter proves it.

    Second call: same host, same URL, and the fixture sees no request at all.
    A pacer that logged a wait but asked anyway would pass every assertion here
    except the counter.
    """
    router = Router(routes={"/clip.mp4": Response(200, b"x" * 4096)}, rate_limited=True)
    with serve(router) as srv:
        url = srv.url_for("/clip.mp4")
        pacer = Pacer(clock=clock)
        discipline = RangeDiscipline(targets_cfg, pacer=pacer)

        first = discipline.validate(url)
        seen_after_first = srv.router.count()
        second = discipline.validate(url)
        assert srv.router.count() == seen_after_first

        clock.advance(7)
        third = discipline.validate(url)

    assert first.alive is False and first.reason == RATE_LIMITED
    assert first.wait == 7.0
    assert second.alive is False and second.reason == RETRY_WINDOW
    assert second.wait == pytest.approx(7.0)
    # The window lifted, so the third attempt was sent — and rate-limited again.
    assert srv.router.count() > seen_after_first
    assert third.reason == RATE_LIMITED


def test_a_retry_after_date_is_read_as_a_moment_not_as_garbage():
    """``Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`` names a point in time."""
    later = retry_after_seconds("Wed, 21 Oct 2026 07:28:00 GMT", now=1_760_000_000.0)
    assert later is not None and later > 0
    assert retry_after_seconds("5", now=0.0) == 5.0
    # A date already past is zero, not a negative wait.
    assert retry_after_seconds("Wed, 21 Oct 2015 07:28:00 GMT", now=1_760_000_000.0) == 0.0
    assert retry_after_seconds("not a date") is None


# -- backoff ----------------------------------------------------------------


def test_backoff_grows_caps_and_comes_from_the_injected_clock_and_rng():
    """The exact sequence, because the RNG is injected rather than global.

    Same seed, same schedule — which is what lets this be tested at all. The cap
    is the host's protection and ours: an unbounded exponential on a long-lived
    host eventually means "never again", which is a decision nobody made.
    """
    def sequence(rng):
        pacer = Pacer(clock=lambda: 1_000.0, rng=rng, base=1.0, cap=60.0)
        return [round(pacer.backoff("h.example", attempt), 3) for attempt in range(1, 9)]

    high = sequence(lambda: 1.0)
    low = sequence(lambda: 0.0)
    assert high[0] == 1.5 and high[1] == 3.0 and high[2] == 6.0
    assert low[0] == 0.5 and low[1] == 1.0
    assert high != low, "the injected RNG is being ignored"
    assert max(high) <= 60.0 and high[-1] == 60.0
    assert sequence(lambda: 1.0) == high, "jitter must be reproducible from the RNG"


def test_a_blocked_host_reports_its_window_and_a_second_block_never_shortens_it(clock):
    pacer = Pacer(clock=clock)
    pacer.block("h.example", 30)
    assert pacer.ready("h.example") is False
    assert pacer.seconds_left("h.example") == 30.0
    pacer.block("h.example", 5)
    assert pacer.seconds_left("h.example") == 30.0
    clock.advance(30)
    assert pacer.ready("h.example") is True


# -- the gates that are not about the host ----------------------------------


def test_an_exhausted_probe_budget_refuses_before_the_socket(targets_cfg):
    """The grant is taken first, so a refusal costs zero requests.

    The same two-grants-per-host shape the prober obeys: one probe grant and one
    bytes grant for the window, both before the send.
    """
    transport = Recorder(RangeResponse(status=206, content_range="bytes 0-511/4096"))
    governor = Governor(policy=Policy(probes_per_day=1))
    discipline = RangeDiscipline(
        targets_cfg, governor=governor, transport=transport, window=512
    )

    assert discipline.validate("http://127.0.0.1:9/a.mp4").alive is True
    verdict = discipline.validate("http://127.0.0.1:9/b.mp4")

    assert verdict.alive is False and verdict.reason == "budget-exhausted"
    assert len(transport.sent) == 1


def test_an_off_allowlist_url_is_a_denial_not_a_verdict(targets_cfg):
    """Refusing to look is different from looking and disliking what is there."""
    discipline = RangeDiscipline(targets_cfg, transport=Recorder(RangeResponse(status=200)))
    with pytest.raises(TargetDenied):
        discipline.validate("http://host-the-operator-never-listed.example/x.mp4")
