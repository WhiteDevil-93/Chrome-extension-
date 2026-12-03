"""A caller that samples a response must not be at the mercy of the host.

`read_limit` exists for probe-shaped callers (a scraper validating a candidate,
a robots.txt fetch): they send a Range header, but nothing obliges a host to
honour one. A server that ignores `Range:` and answers 200 with the whole file
would otherwise make the caller buffer the file — the documented discipline is
one window, never the payload. The cap is enforced here, on both read paths,
because an error page is exactly the oversized surprise a hostile host sends.
"""

from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from widepipe._http import request

BODY_SIZE = 300_000
CAP = 4096
FULL_BODY = b"z" * BODY_SIZE


def _make_handler(hits: list[str]):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            hits.append(path)
            if path == "/big.mp4":
                # Ignores any Range: header and offers the whole file as a 200.
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(FULL_BODY)))
                self.end_headers()
                self.wfile.write(FULL_BODY)
            elif path == "/big-error":
                self.send_response(403)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(FULL_BODY)))
                self.end_headers()
                self.wfile.write(FULL_BODY)
            elif path == "/small.mp4":
                body = b"s" * 100
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

    return Handler


@pytest.fixture
def oversized_server():
    hits: list[str] = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(hits))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}", hits
    server.shutdown()
    server.server_close()


def test_a_capped_read_returns_exactly_the_cap_when_the_host_sends_more(oversized_server):
    base, hits = oversized_server
    status, headers, body = request("GET", f"{base}/big.mp4", read_limit=CAP)
    assert status == 200
    assert len(body) == CAP
    # The cap is a read limit, not a lie about the response: the host's declared
    # length still reports the whole file, so the caller can tell them apart.
    assert int(headers["Content-Length"]) == BODY_SIZE
    assert hits == ["/big.mp4"]


def test_the_cap_applies_to_error_bodies_too(oversized_server):
    base, _hits = oversized_server
    status, _headers, body = request("GET", f"{base}/big-error", read_limit=CAP)
    assert status == 403
    assert len(body) == CAP


def test_an_uncapped_read_still_returns_the_whole_body(oversized_server):
    """Omitting the cap is widepipe's own behaviour and must not change."""
    base, _hits = oversized_server
    status, _headers, body = request("GET", f"{base}/big.mp4")
    assert status == 200
    assert len(body) == BODY_SIZE


def test_a_cap_larger_than_the_body_returns_the_body_not_padding(oversized_server):
    base, _hits = oversized_server
    status, _headers, body = request("GET", f"{base}/small.mp4", read_limit=CAP)
    assert status == 200
    assert body == b"s" * 100
