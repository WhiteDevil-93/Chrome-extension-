"""The default fetches ride widepipe's transport, so they inherit its confinement.

Both scraper transports used to call ``urllib.request.urlopen`` directly, which
follows redirects wherever the ``Location:`` header says. An allowlisted host
could therefore move a robots.txt fetch or a probe to a host the operator never
listed, and the scraper would never see the difference. These tests pin the
opposite: the same allowlist that gated the first request gates the hop, and a
refusal is proven by the decoy host's own hit counter rather than by a message.

The decoy is ``localhost`` while the source is ``127.0.0.1``: both are loopback,
so the test sends no packet off the machine, and only one of them is in the
allowlist the test hands to the scraper. That is what makes "refused, and never
contacted" observable.
"""

from __future__ import annotations

import copy
from contextlib import contextmanager

import pytest
from _servers import Response, Router, serve

from scraper.core.robots import UNREADABLE, Robots
from scraper.core.targets import RedirectRefused
from scraper.enumeration.prober import HEAD_LENGTH, PROBE_SIZE, Prober, http_transport
from scraper.testing import make_targets

# 127.0.0.1 is in scope; localhost is deliberately not.
IN_SCOPE = copy.deepcopy(make_targets())
IN_SCOPE["allow"]["loopback"] = ["127.0.0.1"]


@contextmanager
def _pair(source: Router, decoy: Router):
    """Yield (source_server, decoy_base) with the decoy reachable but unlisted.

    ``FixtureServer.url`` always reports ``127.0.0.1``, which this test's
    allowlist *does* list, so the decoy base is rebuilt on ``localhost`` from
    the same port.
    """
    with serve(decoy, host="localhost") as decoy_server:
        with serve(source) as source_server:
            yield source_server, f"http://localhost:{decoy_server.url.rsplit(':', 1)[1]}"


def test_a_probe_redirect_off_the_allowlist_is_refused_before_the_second_request():
    decoy = Router(catch_all=Response(200, b"x" * 4096, {"Content-Type": "video/mp4"}))
    source = Router(routes={"/media/100.mp4": Response(302, b"")})
    with _pair(source, decoy) as (server, decoy_base):
        source.routes["/media/100.mp4"] = Response(302, b"", {"Location": f"{decoy_base}/steal"})
        prober = Prober(targets=IN_SCOPE)
        with pytest.raises(RedirectRefused, match="redirect refused"):
            prober.probe(server.url_for("/media/100.mp4"))
    # Refusal happens before the hop is issued, so the decoy was never contacted.
    assert decoy.count() == 0


def test_a_robots_redirect_off_the_allowlist_is_refused_not_treated_as_absent():
    decoy = Router(catch_all=Response(200, "User-agent: *\nDisallow:\n"))
    source = Router(routes={"/robots.txt": Response(302, b"")})
    with _pair(source, decoy) as (server, decoy_base):
        source.routes["/robots.txt"] = Response(
            302, b"", {"Location": f"{decoy_base}/robots.txt"}
        )
        robots = Robots(targets=IN_SCOPE)
        with pytest.raises(RedirectRefused, match="redirect refused"):
            robots.decide(server.url_for("/media/100.mp4"))
    assert decoy.count() == 0


def test_a_redirect_within_the_allowlist_is_still_followed():
    """Confinement is not the same as refusing to follow: a listed hop works."""
    router = Router(
        routes={
            "/start": Response(302, b"", {"Location": "/real.mp4"}),
            "/real.mp4": Response(200, b"x" * 4096, {"Content-Type": "video/mp4"}),
        }
    )
    with serve(router) as server:
        result = Prober(targets=make_targets()).probe(server.url_for("/start"))
    assert (result.alive, result.strategy, result.size) == (True, HEAD_LENGTH, 4096)
    assert router.count("/real.mp4") == 1


def test_an_unreadable_robots_status_survives_a_transport_that_returns_status_as_a_value():
    """widepipe hands back 403 as a status, so the robots ladder must keep it.

    A 403 that read as "absent" would flip robots from fail-closed to fail-open.
    """
    router = Router(routes={"/robots.txt": Response(403, b"no")})
    with serve(router) as server:
        decision = Robots(targets=make_targets()).decide(server.url_for("/private/a.mp4"))
    assert decision.allowed is False
    assert decision.reason.startswith(f"{UNREADABLE}:http-403")


def test_a_probe_reads_one_window_even_when_the_host_offers_the_whole_file():
    """A 200 that ignores our Range: must not make a probe buffer the file."""
    router = Router(catch_all=Response(200, b"y" * (PROBE_SIZE * 4)))
    with serve(router) as server:
        result = http_transport(
            server.url_for("/big.mp4"), "GET", [("Accept", "*/*")], targets=IN_SCOPE
        )
    assert result.status == 200
    assert result.body_len == PROBE_SIZE
