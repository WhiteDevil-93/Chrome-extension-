"""Redirect confinement: a 302/301 is an implicit second request, so it must
pass the same allowlist as the URL it came from. This is the plugin-era hole —
the challenge (device-signed) and session cookies would otherwise be handed to
whatever host a `Location:` header points at.

Loopback-green on its own cannot certify redirect behaviour: the plain loopback
suite never issues a redirect, so these tests build a redirect-capable server
and assert both the allowlisted-hop and the refused-foreign-hop outcomes,
including what the stdlib does (or does not) forward of the session cookie.
"""

from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from widepipe._http import request
from widepipe.targets import redirect_allower

from widepipe import RedirectRefused, TargetDenied


class _RedirectState:
    def __init__(self):
        self.captured = {}  # endpoint path -> last Cookie header seen


def _make_handler(state: _RedirectState):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, status, body=b"", ctype="application/json"):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/redir/ok":
                self.send_response(302)
                self.send_header("Location", "/capture")
                self.end_headers()
            elif path == "/capture":
                state.captured["/capture"] = self.headers.get("Cookie")
                self._send(200, b'{"ok":true}')
            elif path == "/redir/foreign":
                self.send_response(302)
                self.send_header("Location", "http://foreign-not-allowlisted.example/steal")
                self.end_headers()
            elif path == "/redir/chain/a":
                self.send_response(302)
                self.send_header("Location", "/redir/chain/b")
                self.end_headers()
            elif path == "/redir/chain/b":
                self.send_response(302)
                self.send_header("Location", "/redir/chain/foreign")
                self.end_headers()
            elif path == "/redir/chain/foreign":
                self.send_response(302)
                self.send_header("Location", "http://foreign-not-allowlisted.example/steal")
                self.end_headers()
            else:
                self._send(404, b'{"error":"unknown"}')

    return Handler


@pytest.fixture
def redirect_server():
    state = _RedirectState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(state))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}", state
    server.shutdown()
    server.server_close()


def _targets():
    return {
        "allow": {"loopback": ["127.0.0.1", "localhost", "::1"],
                  "dev_opt_in_env": "WIDEPIPE_ALLOW_DEV_TARGETS"},
        "deny": {"hosts": ["foreign-not-allowlisted.example"]},
        "dev": [],
    }


def test_allowlisted_redirect_is_followed_and_cookie_is_preserved(redirect_server):
    base, state = redirect_server
    cookie = "sid=operator-owned-synthetic-session"
    status, _headers, body = request(
        "GET", f"{base}/redir/ok", headers={"Cookie": cookie},
        is_allowed=redirect_allower(_targets()),
    )
    assert status == 200
    assert body == b'{"ok":true}'
    # The allowlisted hop must carry the session credential across (pins the
    # running stdlib's redirect cookie-forwarding behaviour).
    assert state.captured.get("/capture") == cookie


def test_foreign_redirect_is_refused_and_never_reaches_the_destination(redirect_server):
    base, state = redirect_server
    with pytest.raises(RedirectRefused, match="redirect refused") as excinfo:
        request(
            "GET", f"{base}/redir/foreign", headers={"Cookie": "sid=x"},
            is_allowed=redirect_allower(_targets()),
        )
    # The source is named so the operator can see where the hop left the scope.
    assert "/redir/foreign" in str(excinfo.value)
    # Refusal happens before the second request is issued: the allowed capture
    # endpoint on the same server was never touched.
    assert "/capture" not in state.captured
    # It is a classified denial, not a transport error.
    assert isinstance(excinfo.value, TargetDenied)


def test_default_refuses_every_redirect_when_no_allower_is_passed(redirect_server):
    base, state = redirect_server
    # Even an allowlisted-looking redirect is refused when the caller omits
    # is_allowed: fail closed by default.
    with pytest.raises(RedirectRefused, match="redirect refused"):
        request("GET", f"{base}/redir/ok")
    assert "/capture" not in state.captured


def test_multi_hop_refusal_carries_the_full_chain(redirect_server):
    base, _state = redirect_server
    with pytest.raises(RedirectRefused) as excinfo:
        request(
            "GET", f"{base}/redir/chain/a",
            is_allowed=redirect_allower(_targets()),
        )
    message = str(excinfo.value)
    # Both intermediate hops must appear, so the operator sees the path taken.
    assert "/redir/chain/a" in message
    assert "/redir/chain/b" in message
    assert "foreign-not-allowlisted.example" in message
