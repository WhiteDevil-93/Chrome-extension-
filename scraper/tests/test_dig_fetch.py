"""The dig's default door rides widepipe's transport, so a hop cannot leave scope.

``page_get`` carries no allowlist, so it refuses every redirect; ``page_fetch``
carries one, so it follows exactly as far as the operator listed. Both cases are
proven by a decoy's own hit counter, never by a message: a refusal that still
contacted the decoy would be a leak wearing an exception.

The decoy is ``localhost`` while the source is ``127.0.0.1``: both loopback, so
no packet leaves the machine, and only one of them is in the allowlist the test
hands the dig.
"""

from __future__ import annotations

import copy
from contextlib import contextmanager

import pytest
from _servers import Response, Router, serve

from scraper.core.targets import RedirectRefused
from scraper.digging._fetch import MAX_PAGE_BYTES, page_fetch, page_get
from scraper.testing import make_targets

IN_SCOPE = copy.deepcopy(make_targets())
IN_SCOPE["allow"]["loopback"] = ["127.0.0.1"]


@contextmanager
def _pair(source: Router, decoy: Router):
    """Yield (source_server, decoy_base) with the decoy reachable but unlisted."""
    with serve(decoy, host="localhost") as decoy_server:
        with serve(source) as source_server:
            yield source_server, f"http://localhost:{decoy_server.url.rsplit(':', 1)[1]}"


def test_a_page_redirect_off_the_allowlist_never_reaches_the_decoy():
    decoy = Router(catch_all=Response(200, b"<html>stolen</html>"))
    source = Router(routes={"/gallery": Response(302, b"", {"Location": "/page-2"})})
    with _pair(source, decoy) as (server, decoy_base):
        source.routes["/gallery"] = Response(302, b"", {"Location": f"{decoy_base}/steal"})
        with pytest.raises(RedirectRefused, match="redirect refused"):
            page_fetch(IN_SCOPE)(server.url_for("/gallery"))
    assert decoy.count() == 0


def test_a_redirect_inside_the_allowlist_is_still_followed():
    router = Router(
        routes={
            "/gallery": Response(302, b"", {"Location": "/gallery/real"}),
            "/gallery/real": Response(200, b"<html>the gallery</html>"),
        }
    )
    with serve(router) as server:
        response = page_fetch(make_targets())(server.url_for("/gallery"))
    assert response.status == 200
    assert b"the gallery" in response.body
    assert router.count("/gallery/real") == 1


def test_a_door_with_no_allowlist_refuses_a_hop_it_cannot_check():
    """page_get is the fail-closed form: a 302 it did not gate is not taken."""
    router = Router(
        routes={
            "/gallery": Response(302, b"", {"Location": "/gallery/real"}),
            "/gallery/real": Response(200, b"<html>the gallery</html>"),
        }
    )
    with serve(router) as server:
        with pytest.raises(RedirectRefused, match="redirect refused"):
            page_get(server.url_for("/gallery"))
    assert router.count("/gallery/real") == 0


def test_an_unreachable_page_is_a_dead_end_value_not_a_crash():
    """Listed but not listening: the lanes read that as a dead end, not a trace."""
    listed = copy.deepcopy(make_targets())
    listed["allow"]["loopback"] = ["127.0.0.1", "127.0.0.2"]
    router = Router(routes={"/x": Response(200, b"x")})
    with serve(router) as server:
        dead = server.url.replace("127.0.0.1", "127.0.0.2")
        assert page_fetch(listed)(dead).status == 0


def test_the_door_reads_at_most_one_page_of_an_unbounded_body():
    """A host that sends more than MAX_PAGE_BYTES cannot make a dig buffer it."""
    router = Router(catch_all=Response(200, b"z" * (MAX_PAGE_BYTES + 4096)))
    with serve(router) as server:
        response = page_fetch(make_targets())(server.url_for("/huge"))
    assert response.status == 200
    assert len(response.body) == MAX_PAGE_BYTES


def test_page_fetch_forwards_session_headers(monkeypatch):
    seen = {}

    def fake_request(method, url, headers, **kwargs):
        seen.update(headers)
        return 200, {"Content-Type": "text/html"}, b"ok"

    monkeypatch.setattr("scraper.digging._fetch.confined_request", fake_request)
    response = page_fetch(make_targets())("http://127.0.0.1/x", headers=(("Cookie", "sid=secret"),))
    assert response.status == 200
    assert seen["Cookie"] == "sid=secret"
