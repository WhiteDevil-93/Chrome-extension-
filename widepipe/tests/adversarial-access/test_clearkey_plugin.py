"""ClearKey licence client: captured body shape, key parsing, zero-egress dry run."""

from __future__ import annotations

import importlib.util
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import UUID

import pytest
from widepipe.guardrails import GuardrailError
from widepipe.seams import AcquireContext

PLUGIN_PATH = Path(__file__).resolve().parents[2] / "plugins" / "licence_clearkey.py"
KID = UUID("b39ebe4b-068b-9cd9-1cd9-be5a5d63650c")
KID_B64 = "s56-SwaLnNkc2b5aXWNlDA"
KEY_B64 = "ABEiM0RVZneImaq7zN3u_w"
KEY_HEX = "00112233445566778899aabbccddeeff"
EXPECTED_BODY = b'{"kids":["s56-SwaLnNkc2b5aXWNlDA"],"type":"temporary"}'


def _load_plugin():
    spec = importlib.util.spec_from_file_location("licence_clearkey_under_test", PLUGIN_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _Server:
    def __init__(self, status: int = 200, reply: dict | None = None):
        self.status = status
        self.reply = reply if reply is not None else {
            "keys": [{"kty": "oct", "k": KEY_B64, "kid": KID_B64}],
            "type": "temporary",
        }
        self.seen: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                outer.seen.append({"headers": dict(self.headers), "body": body})
                payload = json.dumps(outer.reply).encode()
                self.send_response(outer.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.httpd.shutdown()
        self.httpd.server_close()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.httpd.server_port}/ajax/video-key.php?f=DASH"


def _ctx(url: str, *, dry_run: bool) -> AcquireContext:
    return AcquireContext(
        manifest_url="http://127.0.0.1/manifest.mpd",
        licence_url=url,
        kid=KID,
        session_headers={"Cookie": "sid=operator-owned", "x-csrf-token": "token"},
        dry_run=dry_run,
        targets={"allow": {"loopback": ["127.0.0.1"]}},
    )


@pytest.fixture(autouse=True)
def _opt_in(monkeypatch):
    monkeypatch.setenv("WIDEPIPE_ENABLE_LIVE_PATH", "1")


def test_posts_the_captured_shape_and_returns_the_matching_key():
    plugin = _load_plugin()
    with _Server() as server:
        result = plugin.LICENCE_CLIENT.acquire(b"ignored", KID, _ctx(server.url, dry_run=False))
        assert len(server.seen) == 1
        request = server.seen[0]
        assert request["body"] == EXPECTED_BODY
        assert len(request["body"]) == 54
        headers = {key.lower(): value for key, value in request["headers"].items()}
        assert headers["content-type"] == "application/octet-stream"
        assert headers["cookie"] == "sid=operator-owned"
        assert headers["x-csrf-token"] == "token"
        assert headers["origin"] == f"http://127.0.0.1:{server.httpd.server_port}"
    assert result.keys == ((KID.hex, KEY_HEX),)
    assert result.label == "clearkey"


def test_dry_run_builds_the_request_but_egresses_nothing():
    plugin = _load_plugin()
    with _Server() as server:
        result = plugin.LICENCE_CLIENT.acquire(b"ignored", KID, _ctx(server.url, dry_run=True))
        assert server.seen == []
    assert result.payload == EXPECTED_BODY
    assert result.keys == ()


def test_refusal_names_the_csrf_env():
    plugin = _load_plugin()
    with _Server(status=403) as server:
        with pytest.raises(RuntimeError, match="WIDEPIPE_CSRF_TOKEN"):
            plugin.LICENCE_CLIENT.acquire(b"ignored", KID, _ctx(server.url, dry_run=False))


def test_kid_mismatch_is_refused():
    plugin = _load_plugin()
    other = "AAAAAAAAAAAAAAAAAAAAAA"
    with _Server(reply={"keys": [{"kty": "oct", "k": KID_B64, "kid": other}]}) as server:
        with pytest.raises(RuntimeError, match="requested KID"):
            plugin.LICENCE_CLIENT.acquire(b"ignored", KID, _ctx(server.url, dry_run=False))


def test_refuses_without_the_opt_in(monkeypatch):
    monkeypatch.delenv("WIDEPIPE_ENABLE_LIVE_PATH", raising=False)
    plugin = _load_plugin()
    with pytest.raises(GuardrailError, match="WIDEPIPE_ENABLE_LIVE_PATH"):
        plugin.LICENCE_CLIENT.acquire(b"ignored", KID, _ctx("http://127.0.0.1:1/x", dry_run=True))


def test_provider_is_device_free():
    plugin = _load_plugin()
    device = plugin.PROVIDER.provide()
    assert device.handle is None
    assert device.label == "clearkey"
