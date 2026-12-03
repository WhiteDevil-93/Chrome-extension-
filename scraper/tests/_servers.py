"""Loopback fixture servers — the only network targets tests may touch.

One configurable server with route table semantics, mirroring the repo's
fixture doctrine: every site-family archetype a technique needs is a local
server, so a test never sends a packet off the machine. Archetypes here:
a paginated gallery, a soft-404 generator (200 with a fixed-size body for
*any* path), a media host that answers HEAD and byte ranges and can be put in
a 429 mood, and a login wall.

Every request is recorded on the router, which is what makes the
governor-bypass test possible: if the governor refused, the counter stays at
zero and the test can prove nothing was sent.
"""

from __future__ import annotations

import threading
from contextlib import contextmanager
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import ClassVar
from urllib.parse import urlsplit


@dataclass
class Response:
    status: int = 200
    body: bytes = b""
    headers: dict[str, str] = field(default_factory=dict)


@dataclass
class Router:
    """Path → response, with a catch-all and a full request log."""

    routes: dict[str, Response] = field(default_factory=dict)
    catch_all: Response | None = None
    hits: list[tuple[str, str]] = field(default_factory=list)
    rate_limited: bool = False

    def count(self, path: str | None = None) -> int:
        if path is None:
            return len(self.hits)
        return sum(1 for _method, hit in self.hits if hit == path)

    def resolve(self, path: str) -> Response:
        if self.rate_limited:
            return Response(429, b"slow down", {"Retry-After": "7"})
        route = self.routes.get(path)
        return route if route is not None else (self.catch_all or Response(404, b"not found"))


class FixtureServer:
    """A live loopback server plus the router behind it."""

    def __init__(self, router: Router, server: ThreadingHTTPServer) -> None:
        self.router = router
        self._server = server
        self.url = f"http://127.0.0.1:{server.server_address[1]}"

    @property
    def host(self) -> str:
        return "127.0.0.1"

    def url_for(self, path: str) -> str:
        return f"{self.url}{path}"


@contextmanager
def serve(router: Router, host: str = "127.0.0.1"):
    """Serve ``router`` on a free loopback port for the duration of the block."""
    handler = _make_handler(router)
    server = ThreadingHTTPServer((host, 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield FixtureServer(router, server)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _make_handler(router: Router) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version: ClassVar[str] = "HTTP/1.1"
        router_ref: ClassVar[Router] = router

        def log_message(self, *args: object) -> None:  # quiet
            return

        def do_GET(self) -> None:  # noqa: N802 - http.server naming
            self._respond("GET")

        def do_HEAD(self) -> None:  # noqa: N802 - http.server naming
            self._respond("HEAD")

        def _respond(self, method: str) -> None:
            path = urlsplit(self.path).path
            self.router_ref.hits.append((method, path))
            response = self.router_ref.resolve(path)
            body = response.body
            status = response.status
            headers = dict(response.headers)
            range_header = self.headers.get("Range")
            if range_header and method == "GET" and status == 200:
                start, end = _parse_range(range_header, len(body))
                status = 206
                body = body[start : end + 1]
                headers["Content-Range"] = f"bytes {start}-{end}/{len(response.body)}"
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            if method == "GET":
                self.wfile.write(body)

    return Handler


def _parse_range(header: str, size: int) -> tuple[int, int]:
    spec = header.split("=", 1)[-1].strip()
    start_text, _, end_text = spec.partition("-")
    start = int(start_text) if start_text else 0
    end = int(end_text) if end_text else size - 1
    return start, min(end, size - 1)
