"""SOCKS5 routing: an onion destination is reached through the proxy, never dialled.

The fake proxy below stands in for Tor on loopback. It records the greeting,
the CONNECT address type, and the request line it forwards, then answers the
HTTP request itself — so the onion name is never resolved or dialled by this
machine. A test that accidentally skipped the proxy would hit a DNS failure
rather than pass quietly.
"""

from __future__ import annotations

import socket
import threading

import pytest
import widepipe._http as http_mod
from widepipe._http import TransportError
from widepipe._socks import (
    PROXY_VAR,
    ProxyRoute,
    SocksError,
    parse_proxy_url,
    resolve_route,
)

ONION = "synthgallery3fj2h4vqz2m6ynkbf.onion"
ONION_URL = f"http://{ONION}/channels/2-in-1-4some-1-2/"
BODY = b"<html>synthetic onion gallery</html>"


def _recv_exact(sock, count, what):
    chunks = []
    while count:
        chunk = sock.recv(count)
        if not chunk:
            raise AssertionError(f"client closed while waiting for {what}")
        chunks.append(chunk)
        count -= len(chunk)
    return b"".join(chunks)


class FakeSocks:
    """Loopback SOCKS5 proxy that records what the transport asks for."""

    def __init__(self, connect_reply=0x00, require_auth=False, creds=("user", "pw"),
                 insist_auth=False, silent_after_connect=False):
        self.connect_reply = connect_reply
        self.require_auth = require_auth
        self.creds = creds
        # A conformant proxy answers 0xFF when the client offers nothing usable;
        # an insistent one demands username/password anyway. The two drive
        # different client refusals, so both need to be reachable.
        self.insist_auth = insist_auth
        self.silent_after_connect = silent_after_connect
        self.greetings: list[list[int]] = []
        self.connects: list[dict] = []
        self.requests: list[dict] = []
        self.auth_attempts: list[tuple] = []
        self.accepted = 0
        self._live: list[socket.socket] = []
        self._lock = threading.Lock()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(4)
        self.port = self._sock.getsockname()[1]
        self._thread = threading.Thread(target=self._accept, daemon=True)
        self._thread.start()

    @property
    def route(self) -> ProxyRoute:
        return ProxyRoute("127.0.0.1", self.port)

    def _accept(self):
        while True:
            try:
                conn, _ = self._sock.accept()
            except OSError:
                return
            with self._lock:
                self.accepted += 1
                self._live.append(conn)
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn):
        try:
            with conn:
                self._handshake(conn)
        except (AssertionError, OSError):
            pass

    def _handshake(self, conn):
        version, nmethods = _recv_exact(conn, 2, "greeting")
        assert version == 0x05, f"expected SOCKS5 greeting, got 0x{version:02x}"
        methods = list(_recv_exact(conn, nmethods, "methods"))
        self.greetings.append(methods)
        if self.require_auth:
            if 0x02 not in methods:
                conn.sendall(b"\x05\x02" if self.insist_auth else b"\x05\xff")
                return
            conn.sendall(b"\x05\x02")
            subver = _recv_exact(conn, 1, "auth version")[0]
            ulen = _recv_exact(conn, 1, "username length")[0]
            user = _recv_exact(conn, ulen, "username").decode()
            plen = _recv_exact(conn, 1, "password length")[0]
            password = _recv_exact(conn, plen, "password").decode()
            self.auth_attempts.append((subver, user, password))
            if (user, password) != self.creds:
                conn.sendall(b"\x01\x01")
                return
            conn.sendall(b"\x01\x00")
        else:
            assert 0x00 in methods, f"no-auth not offered: {methods}"
            conn.sendall(b"\x05\x00")

        cver, cmd, _rsv, atyp = _recv_exact(conn, 4, "CONNECT header")
        assert cver == 0x05, f"CONNECT version 0x{cver:02x}"
        if atyp == 0x01:
            host = socket.inet_ntoa(_recv_exact(conn, 4, "IPv4 target"))
        elif atyp == 0x03:
            length = _recv_exact(conn, 1, "domain length")[0]
            host = _recv_exact(conn, length, "domain target").decode()
        elif atyp == 0x04:
            host = socket.inet_ntop(socket.AF_INET6, _recv_exact(conn, 16, "IPv6 target"))
        else:
            host = f"<unknown atyp {atyp}>"
        port = int.from_bytes(_recv_exact(conn, 2, "target port"), "big")
        self.connects.append({"version": cver, "cmd": cmd, "atyp": atyp,
                              "host": host, "port": port})
        if self.connect_reply:
            conn.sendall(bytes([5, self.connect_reply, 0, 1]) + b"\x00" * 4 + b"\x00\x00")
            return
        conn.sendall(b"\x05\x00\x00\x01" + b"\x00" * 4 + b"\x00\x00")
        if self.silent_after_connect:
            # Tunnel established, then the origin never answers: the client's
            # socket timeout is the only thing that ends this.
            threading.Event().wait(30)
        self._serve_http(conn)

    def _serve_http(self, conn):
        reader = conn.makefile("rb")
        line = reader.readline().decode("latin-1").strip()
        headers = {}
        while True:
            raw = reader.readline()
            if not raw or raw in (b"\r\n", b"\n"):
                break
            name, _, value = raw.decode("latin-1").partition(":")
            headers[name.strip().lower()] = value.strip()
        self.requests.append({"line": line, "headers": headers})
        conn.sendall(
            f"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
            f"Content-Length: {len(BODY)}\r\nConnection: close\r\n\r\n".encode()
            + BODY
        )

    def close(self):
        try:
            self._sock.close()
        except OSError:
            pass
        with self._lock:
            for conn in self._live:
                try:
                    conn.close()
                except OSError:
                    pass
            self._live.clear()


@pytest.fixture(autouse=True)
def hermetic(monkeypatch):
    """No ambient proxy variables, no leftovers in the request log."""
    for var in (PROXY_VAR, "ALL_PROXY", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
        monkeypatch.delenv(var, raising=False)
    http_mod.REQUEST_LOG.clear()
    yield
    http_mod.REQUEST_LOG.clear()


@pytest.fixture
def proxy():
    server = FakeSocks()
    yield server
    server.close()


# --- the route is taken, and it is taken correctly -----------------------

def test_onion_reaches_origin_through_the_proxy(proxy):
    status, _headers, body = http_mod.request(
        "GET", ONION_URL, timeout=5.0, via=proxy.route)

    assert status == 200
    assert body == BODY
    assert proxy.accepted == 1


def test_connect_carries_a_domain_not_a_resolved_address(proxy):
    """ATYP 0x03 is the no-local-DNS property: the proxy resolves the name."""
    http_mod.request("GET", ONION_URL, timeout=5.0, via=proxy.route)

    assert len(proxy.connects) == 1
    connect = proxy.connects[0]
    assert connect["atyp"] == 0x03
    assert connect["host"] == ONION
    assert connect["port"] == 80
    assert connect["cmd"] == 0x01


def test_tunnelled_request_line_is_origin_form(proxy):
    """The origin server gets GET /path, not the absolute-URI proxy form."""
    http_mod.request("GET", ONION_URL, timeout=5.0, via=proxy.route)

    assert len(proxy.requests) == 1
    method, path, _version = proxy.requests[0]["line"].split(" ", 2)
    assert method == "GET"
    assert path == "/channels/2-in-1-4some-1-2/"


# --- no route means nothing leaves --------------------------------------

def test_onion_without_a_route_is_refused_and_nothing_is_sent():
    with pytest.raises(TransportError) as raised:
        http_mod.request("GET", ONION_URL, timeout=5.0)

    message = str(raised.value)
    assert PROXY_VAR in message
    assert "9150" in message and "9050" in message
    assert http_mod.REQUEST_LOG == []


def test_nonsocks_fallback_is_named_not_swallowed(monkeypatch):
    monkeypatch.setenv("ALL_PROXY", "http://corp-proxy.invalid:3128")

    with pytest.raises(TransportError) as raised:
        http_mod.request("GET", ONION_URL, timeout=5.0)

    assert "ALL_PROXY" in str(raised.value)
    assert http_mod.REQUEST_LOG == []


def test_connect_refusal_is_classified():
    proxy = FakeSocks(connect_reply=0x02)
    try:
        with pytest.raises(TransportError) as raised:
            http_mod.request("GET", ONION_URL, timeout=5.0, via=proxy.route)
    finally:
        proxy.close()

    assert "not allowed by ruleset" in str(raised.value)


def test_proxy_demanding_auth_without_credentials_is_named():
    proxy = FakeSocks(require_auth=True, insist_auth=True)
    try:
        with pytest.raises(TransportError) as raised:
            http_mod.request("GET", ONION_URL, timeout=5.0, via=proxy.route)
    finally:
        proxy.close()

    assert "username/password" in str(raised.value)
    assert proxy.auth_attempts == []


def test_proxy_offering_no_usable_method_is_named():
    """0xFF selection is not silently retried as a no-auth tunnel."""
    proxy = FakeSocks(require_auth=True)
    try:
        with pytest.raises(TransportError) as raised:
            http_mod.request("GET", ONION_URL, timeout=5.0, via=proxy.route)
    finally:
        proxy.close()

    assert "unusable auth method 0xff" in str(raised.value)


def test_a_silent_origin_times_out_instead_of_hanging():
    """The socket timeout survives the tunnel.

    Without it the request blocks forever on a proxy that completes CONNECT
    and then says nothing, so this assertion is the discrimination test for
    the timeout staying armed.
    """
    proxy = FakeSocks(silent_after_connect=True)
    outcome: list = []

    def dial():
        try:
            http_mod.request("GET", ONION_URL, timeout=1.0, via=proxy.route)
            outcome.append("no error")
        except TransportError as error:
            outcome.append(error)
        except BaseException as error:  # noqa: BLE001 - reported as a failure
            outcome.append(f"unexpected {type(error).__name__}: {error}")

    thread = threading.Thread(target=dial, daemon=True)
    thread.start()
    thread.join(timeout=15)
    proxy.close()

    assert not thread.is_alive(), "request never returned: timeout not applied"
    assert len(outcome) == 1 and isinstance(outcome[0], TransportError), outcome
    assert proxy.connects, "CONNECT should have completed before the silence"


def test_proxy_credentials_are_offered_and_masked_in_the_log():
    proxy = FakeSocks(require_auth=True, creds=("tor-user", "s3cret"))
    try:
        route = ProxyRoute("127.0.0.1", proxy.port, "tor-user", "s3cret")
        status, _headers, _body = http_mod.request(
            "GET", ONION_URL, timeout=5.0, via=route)
    finally:
        proxy.close()

    assert status == 200
    assert proxy.auth_attempts == [(0x01, "tor-user", "s3cret")]
    recorded = http_mod.REQUEST_LOG[-1]["via"]
    assert "s3cret" not in recorded
    assert "tor-user" in recorded


# --- what the log says about the route ----------------------------------

def test_via_records_the_proxy_for_a_routed_request(proxy):
    http_mod.request("GET", ONION_URL, timeout=5.0, via=proxy.route)

    assert len(http_mod.REQUEST_LOG) == 1
    assert http_mod.REQUEST_LOG[0]["via"] == f"socks5://127.0.0.1:{proxy.port}"


def test_via_records_direct_for_an_unrouted_request(mock):
    status, _headers, _body = http_mod.request("GET", f"{mock}/html", timeout=5.0)

    assert status == 200
    assert http_mod.REQUEST_LOG[-1]["via"] == "direct"


def test_loopback_is_never_proxied(proxy, mock):
    status, _headers, _body = http_mod.request(
        "GET", f"{mock}/html", timeout=5.0, via=proxy.route)

    assert status == 200
    assert proxy.accepted == 0
    assert http_mod.REQUEST_LOG[-1]["via"] == "direct"


def test_all_proxy_socks_value_is_honoured(proxy, monkeypatch):
    monkeypatch.setenv("all_proxy", f"socks5://127.0.0.1:{proxy.port}")
    status, _headers, body = http_mod.request("GET", ONION_URL, timeout=5.0)

    assert status == 200
    assert body == BODY
    assert http_mod.REQUEST_LOG[-1]["via"] == f"socks5://127.0.0.1:{proxy.port}"


# --- parsing and resolution as pure decisions ---------------------------

def test_parse_proxy_url_accepts_the_documented_forms():
    assert parse_proxy_url("socks5://127.0.0.1:9150") == ProxyRoute("127.0.0.1", 9150)
    assert parse_proxy_url("socks5h://localhost") == ProxyRoute("localhost", 9050)
    assert parse_proxy_url("socks://10.0.0.1:1080") == ProxyRoute("10.0.0.1", 1080)
    routed = parse_proxy_url("socks5://u%40ser:pw%3A1@127.0.0.1:9050")
    assert (routed.username, routed.password) == ("u@ser", "pw:1")


@pytest.mark.parametrize("value,expect", [
    ("http://proxy.invalid:3128", "not socks5"),
    ("socks4://proxy.invalid:1080", "SOCKS4".lower()),
    ("proxy.invalid:9150", "no scheme"),
    ("socks5://[::1", "bracket"),
    ("socks5://host:0", "outside"),
])
def test_parse_proxy_url_refusals_name_the_problem(value, expect):
    with pytest.raises(SocksError) as raised:
        parse_proxy_url(value)
    assert expect in str(raised.value).lower()


def test_resolve_route_decides_without_dialling(proxy):
    route = proxy.route

    assert resolve_route(ONION_URL, via=route) == (route.name, route)
    assert resolve_route("https://www.sex.com/x", via=route) == (route.name, route)
    assert resolve_route("http://127.0.0.1:8123/x", via=route) == ("direct", None)
    assert resolve_route("http://example.invalid/x") == ("direct", None)


def test_resolve_route_refuses_onion_with_no_route():
    with pytest.raises(SocksError) as raised:
        resolve_route(ONION_URL)
    assert PROXY_VAR in str(raised.value)


def test_https_scheme_also_routes_through_the_proxy(proxy):
    """The https handler is in the opener, not just the http one.

    The fake proxy answers plain HTTP and holds no certificate, so the TLS
    handshake that follows CONNECT cannot complete and the call raises. What
    is proven here is that an https:// onion is CONNECTed to port 443 through
    the proxy rather than dialled directly, and that a tunnel which cannot
    produce a verified TLS session is a raised refusal rather than a hang.
    The handshake that does complete — a certificate the client trusts, bytes
    back through the tunnel — is in ``test_socks_tls.py``.
    """
    with pytest.raises(TransportError):
        http_mod.request("GET", f"https://{ONION}/", timeout=3.0, via=proxy.route)

    assert len(proxy.connects) == 1
    assert proxy.connects[0]["host"] == ONION
    assert proxy.connects[0]["port"] == 443
    assert proxy.connects[0]["atyp"] == 0x03
