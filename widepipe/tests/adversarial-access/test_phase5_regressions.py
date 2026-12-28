"""Phase 5 widepipe credential and licence-template controls."""
from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from widepipe.__main__ import _session_for
from widepipe._http import request
from widepipe.session import bootstrap_session
from widepipe.urls import render_licence_url


TARGETS = {"allow": {"loopback": ["127.0.0.1"]}, "deny": {"hosts": []}, "dev": []}
KID = UUID("00112233-4455-6677-8899-aabbccddeeff")


def test_cross_port_allowlisted_redirect_strips_credentials(monkeypatch):
    monkeypatch.delenv("WIDEPIPE_SOCKS_PROXY", raising=False)
    captured = {}

    class Destination(BaseHTTPRequestHandler):
        def do_GET(self):
            captured["cookie"] = self.headers.get("Cookie")
            captured["authorization"] = self.headers.get("Authorization")
            captured["proxy"] = self.headers.get("Proxy-Authorization")
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *_args):
            pass

    destination = ThreadingHTTPServer(("127.0.0.1", 0), Destination)
    destination_thread = threading.Thread(target=destination.serve_forever, daemon=True)
    destination_thread.start()
    destination_url = f"http://127.0.0.1:{destination.server_address[1]}/capture"

    class Source(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(302)
            self.send_header("Location", destination_url)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *_args):
            pass

    source = ThreadingHTTPServer(("127.0.0.1", 0), Source)
    source_thread = threading.Thread(target=source.serve_forever, daemon=True)
    source_thread.start()
    try:
        status, _headers, body = request(
            "GET", f"http://127.0.0.1:{source.server_address[1]}/start",
            headers={"Cookie": "sid=secret", "Authorization": "Bearer secret",
                     "Proxy-Authorization": "Basic secret"},
            is_allowed=lambda _url: True)
        assert (status, body) == (200, b"ok")
        assert captured == {"cookie": None, "authorization": None, "proxy": None}
    finally:
        source.shutdown(); source.server_close()
        destination.shutdown(); destination.server_close()


def test_lowercasecredential_names_are_canonicalized_and_entitled():
    session = _session_for(
        "http://127.0.0.1:9/manifest.mpd",
        {"cookie": "sid=lower", "authorization": "Bearer lower", "referer": "https://page.test/"},
        TARGETS)
    assert session.cookie_header == "sid=lower"
    assert session.auth_header == "Bearer lower"
    headers = session.headers()
    assert headers["Cookie"] == "sid=lower"
    assert headers["Authorization"] == "Bearer lower"
    assert "cookie" not in headers and "authorization" not in headers
    assert bootstrap_session(session, TARGETS, gate_path="").gate_status == 0


def test_licence_template_values_roundtrip_through_query_encoding():
    manifest = "https://media.test/m.mpd?a=1&b=two words#frag"
    session = "a&b #"
    rendered = render_licence_url(
        "http://127.0.0.1:9/licence?manifest={manifest_url}&session={session_id}",
        kid=KID, manifest_url=manifest, session_id=session, targets=TARGETS)
    query = parse_qs(urlsplit(rendered).query)
    assert query["manifest"] == [manifest]
    assert query["session"] == [session]
    assert "%26" in rendered and "%20" in rendered

    based = render_licence_url(
        "{origin}/licence?kid={kid_hex}", kid=KID,
        manifest_url="http://127.0.0.1:9/manifest.mpd", targets=TARGETS)
    assert based.startswith("http://127.0.0.1:9/licence?kid=")
