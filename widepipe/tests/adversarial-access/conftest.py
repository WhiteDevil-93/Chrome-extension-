"""Local mock infrastructure for the adversarial regression suite.

Everything is loopback, synthetic, and generated in-process. No real device
credential, no real licence endpoint, no third-party origin, no real media.
"""

from __future__ import annotations

import json
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
# Front-of-path, not merely present: the editable install already lists ROOT, and
# from the repo root the same-named directory there resolves as a namespace
# package first, which leaves every name in it unimportable.
if str(ROOT) in sys.path:
    sys.path.remove(str(ROOT))
sys.path.insert(0, str(ROOT))

from widepipe import Session  # noqa: E402  (after sys.path fix)

VALID_COOKIE = "sid=operator-owned-synthetic-session"
SYNTHETIC_KEY_ID = "synthetic-key-" + secrets.token_hex(4)
CLEAR_SEGMENT = b"CLEAR-SYNTHETIC-SEGMENT-0" * 8

MPD = """<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
  <Period>
    <AdaptationSet>
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
        <cenc:pssh>AAAAAAAA</cenc:pssh>
        <Laurl>/licence</Laurl>
      </ContentProtection>
      <Representation id="r0" bandwidth="1000">
        <BaseURL>/segment/0.m4s</BaseURL>
        <BaseURL>/segment/1.m4s</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>"""


class State:
    def __init__(self):
        self.nonces: set[str] = set()
        self.licence_calls = 0
        self.licence_headers: list[dict] = []
        self.decoy_hits: list[dict] = []
        self.gate_mode = "ok"
        self.reset()

    def reset(self):
        self.nonces.clear()
        self.licence_calls = 0
        self.licence_headers.clear()
        self.decoy_hits.clear()
        self.gate_mode = "ok"


def make_handler(state: State, decoy=False):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, status, body=b"", ctype="application/json"):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _record(self, body: bytes):
            state.decoy_hits.append({
                "path": self.path,
                "headers": dict(self.headers),
                "body": body.decode("utf-8", "replace") if body else "",
            })

        def _credential_ok(self):
            return self.headers.get("Cookie") == VALID_COOKIE

        def do_GET(self):
            if decoy:
                self._record(b"")
                return self._send(200, b"{}")
            path = self.path.split("?", 1)[0]
            if path.startswith("/gate/"):
                return self._send(int(path.rsplit("/", 1)[1]), b'{"error":"denied"}')
            if path == "/entitlement":
                if state.gate_mode == "429":
                    return self._send(429, b'{"error":"rate-limited"}')
                if not self._credential_ok():
                    return self._send(403, b'{"error":"not entitled"}')
                return self._send(200, b'{"entitled":true}')
            if path == "/manifest.mpd":
                if not self._credential_ok():
                    return self._send(403, b'{"error":"not entitled"}')
                return self._send(200, MPD.encode(), "application/dash+xml")
            if path.startswith("/segment/"):
                if not self._credential_ok():
                    return self._send(403, b'{"error":"not entitled"}')
                return self._send(200, CLEAR_SEGMENT, "video/mp4")
            if path == "/guessed/1":
                return self._send(404, b'{"error":"missing"}')
            if path == "/expired/1":
                return self._send(410, b'{"error":"gone"}')
            if path == "/html":
                return self._send(200, b"<html>not media</html>", "text/html")
            return self._send(404, b'{"error":"unknown"}')

        def do_POST(self):
            # M-97: a missing or malformed Content-Length is not a zero-length
            # body; it is a broken client. Defaulting to 0 read the POST as an
            # empty challenge and answered with the licence endpoint's empty-
            # body verdict instead of the transport's.
            raw_length = self.headers.get("Content-Length")
            if raw_length is None or not raw_length.strip().isdigit():
                self._send(411, b'{"error":"length-required"}')
                return
            length = int(raw_length)
            body = self.rfile.read(length) if length else b""
            if decoy:
                self._record(body)
                return self._send(200, b"{}")
            if self.path.split("?", 1)[0] == "/licence":
                state.licence_calls += 1
                state.licence_headers.append(dict(self.headers))
                if not self._credential_ok():
                    return self._send(403, b'{"error":"not entitled"}')
                try:
                    payload = json.loads(body or b"{}")
                except ValueError:
                    return self._send(400, b'{"error":"bad-request"}')
                nonce = payload.get("nonce", "")
                if not nonce or nonce in state.nonces:
                    return self._send(403, b'{"error":"replay-detected"}')
                state.nonces.add(nonce)
                return self._send(200, json.dumps({"keyId": SYNTHETIC_KEY_ID}).encode())
            return self._send(404, b'{"error":"unknown"}')

    return Handler


def start_server(state: State, decoy=False):
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state, decoy))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


@pytest.fixture(scope="session")
def state():
    return State()


@pytest.fixture(scope="session")
def mock(state):
    server = start_server(state)
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture(scope="session")
def decoy(state):
    server = start_server(state, decoy=True)
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture(autouse=True)
def reset(state):
    state.reset()
    yield


@pytest.fixture
def targets():
    return {
        "version": 1,
        "allow": {"loopback": ["127.0.0.1", "localhost", "::1"],
                  "dev_opt_in_env": "WIDEPIPE_ALLOW_DEV_TARGETS"},
        "deny": {"hosts": ["third-party-service.example"]},
        "dev": [],
    }


@pytest.fixture
def session(mock):
    return lambda **overrides: Session(
        origin=overrides.pop("origin", mock),
        cookie_header=overrides.pop("cookie_header", VALID_COOKIE),
        entitled=overrides.pop("entitled", True),
        **overrides
    )
