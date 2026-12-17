"""The desktop app's testable surface.

The window itself needs a display and a Qt event loop; these tests pin the
piece the attach/own decision rests on — probe_port — and that the module
imports cleanly against the refactored boot path.
"""

import http.server
import threading

import pytest

from hub.desktop_app import probe_port


def test_probe_port_is_none_for_a_dead_port():
    assert probe_port(1, timeout=0.5) is None


def test_probe_port_reports_any_http_answer():
    # /health-style gating is the hub's; the probe only needs SOME answer,
    # including an error status — a 401 still proves the process is up.
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(401)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        assert probe_port(server.server_address[1], timeout=2.0) == 401
    finally:
        server.shutdown()
        server.server_close()


def test_desktop_app_module_imports():
    import hub.desktop_app as desktop_app
    assert callable(desktop_app.main)
    assert callable(desktop_app.probe_port)
    # The boot path is shared with the tray/headless entry, not duplicated.
    from hub.__main__ import boot_server
    assert callable(boot_server)

def test_console_url_carries_the_token_only_when_there_is_one():
    from hub.desktop_app import build_console_url
    plain = build_console_url(18790, "")
    assert plain == "http://127.0.0.1:18790/"
    with_token = build_console_url(18790, "tok&=/+")
    assert with_token.startswith("http://127.0.0.1:18790/?token=")
    assert "tok%26%3D%2F%2B" in with_token


def test_blank_popup_stub_is_not_opened_in_the_browser():
    # console.js opens about:blank BEFORE it knows the URL, then points the tab
    # at the real page; opening the stub in the browser would front the operator
    # with an empty tab for every presented link.
    from hub.desktop_app import popup_should_open
    assert popup_should_open("https://example.com/page") is True
    assert popup_should_open("about:blank") is False
    assert popup_should_open("about:blank/") is not True  # tolerant, not a page
    assert popup_should_open("") is False
    assert popup_should_open("   ") is False
    assert popup_should_open("ABOUT:BLANK") is False
