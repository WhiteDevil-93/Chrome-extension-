#!/usr/bin/env python3
"""Prototype for the planned REQUIRE_SESSION=1 fixture gate ticket.

Stands in for the session-enforcement closure of the licence fixture:
`GET /entitlement` -> 401 (a real HTTP 401/403, so the harness classifies
it on the `entitlement-denied` branch — clean reason, exit 1 — rather than
crashing with a traceback). Every other path -> 404.

Used as the cell-4 negative gate in the 2026-12-02 acceptance matrix
(see fixtures/README.md, "Recorded state"). Until the REQUIRE_SESSION=1
ticket lands, `licence_fixture.py` keeps its toy always-200 behaviour and
this file is the standalone stand-in for a credentialed gate.

Known fix applied (2026-12-02): the 401 body's Content-Length must be
`len(body)`; the earlier off-by-one left the client short one byte and
surfaced as `IncompleteRead`.

Run: python fixtures/denial_gate.py   (listens on 127.0.0.1:14498)
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_a):
        pass

    def do_GET(self):
        if self.path.split("?")[0].rstrip("/") == "/entitlement":
            body = b'{"status":"401"}'
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 14498), H).serve_forever()
