"""SOCKS5 routing for the stdlib HTTP helper.

An `.onion` origin cannot be resolved by the local resolver at all: the name is
meaningless outside the Tor circuit, so a direct dial fails with a DNS error
that looks like a dead site but is really a missing route. This module decides
*where* a request leaves from and gives `_http` urllib handlers that dial
through a SOCKS5 proxy instead of the destination.

Two properties are deliberate:

* Remote resolution. CONNECT is sent with address type 0x03 (domainname), so
  the proxy resolves the name. The local machine never queries it, which is
  both the leak-free behaviour and the only thing that works for `.onion`.
* Fail closed and named. There is no hard-coded default proxy address. An
  `.onion` request with no configured route raises a refusal that names the
  variable the operator has to set, rather than guessing Tor's port and
  reporting a timeout three seconds later.
"""

from __future__ import annotations

import http.client
import ipaddress
import os
import socket
import ssl
import urllib.parse
import urllib.request

from .guardrails import redact

DIRECT = "direct"
DEFAULT_SOCKS_PORT = 9050
PROXY_VAR = "WIDEPIPE_SOCKS_PROXY"
FALLBACK_VARS = ("ALL_PROXY", "all_proxy")
TOR_HINT = "Tor Browser's built-in client (127.0.0.1:9150) or a tor daemon (127.0.0.1:9050)"

SOCKS5_SCHEMES = frozenset({"socks5", "socks5h", "socks"})
UNSUPPORTED_SOCKS_SCHEMES = frozenset({"socks4", "socks4a"})

_REPLY_REASONS = {
    0x01: "general SOCKS server failure",
    0x02: "connection not allowed by ruleset",
    0x03: "network unreachable",
    0x04: "host unreachable",
    0x05: "connection refused by destination host",
    0x06: "TTL expired",
    0x07: "command not supported",
    0x08: "address type not supported",
}


class SocksError(RuntimeError):
    """No route, a route that cannot be understood, or a refused tunnel."""


class ProxyRoute:
    """A SOCKS5 proxy to dial. Immutable so a resolved route is safe to share."""

    __slots__ = ("host", "port", "username", "password")

    def __init__(self, host: str, port: int, username: str | None = None,
                 password: str | None = None):
        object.__setattr__(self, "host", host)
        object.__setattr__(self, "port", int(port))
        object.__setattr__(self, "username", username)
        object.__setattr__(self, "password", password)

    def __setattr__(self, name, value):
        raise AttributeError(f"ProxyRoute is immutable ({name})")

    @property
    def name(self) -> str:
        """Log-safe identity: the password never appears in it."""
        if self.username:
            creds = f"{self.username}:***@" if self.password else f"{self.username}@"
        else:
            creds = ""
        return f"socks5://{creds}{self.host}:{self.port}"

    def __repr__(self) -> str:
        return f"ProxyRoute({self.name})"

    def __eq__(self, other):
        if not isinstance(other, ProxyRoute):
            return NotImplemented
        return (self.host, self.port, self.username, self.password) == (
            other.host, other.port, other.username, other.password)

    def __hash__(self):
        return hash((self.host, self.port, self.username, self.password))


def is_onion_host(host: str | None) -> bool:
    """True for a `.onion` hostname, the only name that needs the route."""
    if not host:
        return False
    return host.rstrip(".").lower().endswith(".onion")


def is_loopback_host(host: str | None) -> bool:
    """True for hosts that must never leave the machine through a proxy."""
    if not host:
        return False
    name = host.rstrip(".").lower()
    if name == "localhost":
        return True
    try:
        return ipaddress.ip_address(name).is_loopback
    except ValueError:
        return False


def _split_host_port(text: str, default_port: int) -> tuple[str, int]:
    text = text.strip()
    if not text:
        raise SocksError("proxy value carries no host")
    if text.startswith("["):
        host, closed, tail = text[1:].partition("]")
        if not closed:
            raise SocksError(f"proxy host {text!r} has an unclosed bracket")
        rest = tail
    else:
        host, colon, rest = text.partition(":")
        if colon and ":" in rest:
            raise SocksError(f"proxy host {text!r} needs brackets around an IPv6 address")
        rest = colon + rest
    if rest:
        if not rest.startswith(":"):
            raise SocksError(f"proxy host {text!r} has trailing junk after the host")
        port_text = rest[1:]
    else:
        port_text = ""
    if not host:
        raise SocksError(f"proxy value {text!r} carries no host")
    try:
        port = int(port_text) if port_text else default_port
    except ValueError as error:
        raise SocksError(f"proxy port {port_text!r} is not a number") from error
    if not 1 <= port <= 65535:
        raise SocksError(f"proxy port {port} is outside 1..65535")
    return host, port


def parse_proxy_url(value: str) -> ProxyRoute:
    """Read `socks5://[user[:pass]@]host[:port]` (also `socks5h://`, `socks://`).

    A non-SOCKS scheme is refused by name rather than skipped: an operator who
    pastes an `http://` proxy into a SOCKS variable wants to be told, not to
    watch a direct dial time out.
    """
    text = (value or "").strip()
    if not text:
        raise SocksError("proxy value is empty")
    scheme, sep, rest = text.partition("://")
    if not sep:
        raise SocksError(
            f"proxy value {text!r} has no scheme; expected the form socks5://host:port")
    scheme = scheme.lower()
    if scheme in UNSUPPORTED_SOCKS_SCHEMES:
        raise SocksError(
            f"proxy scheme {scheme!r} is not supported: this transport speaks SOCKS5 "
            f"({PROXY_VAR}=socks5h://127.0.0.1:9150)")
    if scheme not in SOCKS5_SCHEMES:
        raise SocksError(
            f"proxy scheme {scheme!r} is not SOCKS5: {PROXY_VAR} accepts "
            f"{', '.join(sorted(SOCKS5_SCHEMES))} only")
    rest = rest.split("/", 1)[0]
    userinfo, at, hostport = rest.rpartition("@")
    username = password = None
    if at:
        username, _, password = userinfo.partition(":")
        username = urllib.parse.unquote(username) or None
        password = urllib.parse.unquote(password) or None
    elif userinfo:
        raise SocksError(f"proxy value {text!r} carries user info with no @ separator")
    host, port = _split_host_port(hostport, DEFAULT_SOCKS_PORT)
    return ProxyRoute(host, port, username, password)


def _candidate_values(via) -> list[tuple[str, object]]:
    """(origin, value) pairs in precedence order, empty values dropped.

    A value is either a proxy URL string or an already-built ProxyRoute.
    """
    pairs: list[tuple[str, object]] = []
    if via is not None:
        pairs.append(("the via argument", via))
    for var in (PROXY_VAR, *FALLBACK_VARS):
        value = os.environ.get(var, "")
        if value.strip():
            pairs.append((var, value))
    return pairs


def resolve_route(url: str, via=None) -> tuple[str, ProxyRoute | None]:
    """Decide how `url` leaves: returns (route name for the log, route or None).

    `via` accepts either a proxy URL string or a ProxyRoute; a route object is
    used as given, a string is parsed (and a bad string raises rather than
    silently falling through to the environment).

    Rules, in order:
      1. A loopback destination is never proxied, even when a route is set.
      2. `via` (explicit) beats `WIDEPIPE_SOCKS_PROXY`, which beats
         `ALL_PROXY`/`all_proxy` — but only a SOCKS-family value is honoured.
      3. An `.onion` destination with no usable route is a named refusal.
      4. Anything else with a route set goes through it; otherwise direct.
    """
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").rstrip(".").lower()
    if not host:
        raise SocksError(f"cannot route {redact(url)}: the URL carries no host")

    if is_loopback_host(host):
        return DIRECT, None

    route = None
    skipped: list[str] = []
    for origin, value in _candidate_values(via):
        try:
            route = value if isinstance(value, ProxyRoute) else parse_proxy_url(value)
        except SocksError as error:
            if origin == "the via argument":
                raise
            skipped.append(f"{origin}={value!r} ignored ({error})")
            continue
        break

    if route is None:
        if is_onion_host(host):
            detail = f"; {'. '.join(skipped)}" if skipped else ""
            raise SocksError(
                f"{host} is a .onion destination and no SOCKS5 route is configured. "
                f"Set {PROXY_VAR} to your {TOR_HINT}; this transport will not guess a "
                f"proxy address{detail}")
        return DIRECT, None
    return route.name, route


# --- wire protocol -------------------------------------------------------

def _recv_exact(sock: socket.socket, count: int, what: str) -> bytes:
    chunks = []
    remaining = count
    while remaining:
        try:
            chunk = sock.recv(remaining)
        except socket.timeout as error:
            raise SocksError(f"timed out waiting for {what}") from error
        except OSError as error:
            raise SocksError(f"socket error waiting for {what}: {error}") from error
        if not chunk:
            raise SocksError(f"proxy closed the connection while waiting for {what}")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _skip_socks5_address(sock: socket.socket, atyp: int) -> None:
    # BND.PORT follows BND.ADDR for every address type (RFC 1928 section 6).
    # Skipping only the address leaves those two bytes in the stream, where the
    # first byte of the origin's status line is read straight after them.
    if atyp == 0x01:
        _recv_exact(sock, 4 + 2, "IPv4 bound address and port")
    elif atyp == 0x03:
        (length,) = _recv_exact(sock, 1, "domainname length")
        _recv_exact(sock, length + 2, "bound domainname and port")
    elif atyp == 0x04:
        _recv_exact(sock, 16 + 2, "IPv6 bound address and port")
    else:
        raise SocksError(f"proxy reported unknown address type 0x{atyp:02x}")


def open_tunnel(route: ProxyRoute, host: str, port: int,
                timeout: float | None) -> socket.socket:
    """Dial `route` and CONNECT to host:port. Returns a socket speaking to origin.

    The greeting offers no-auth, plus username/password when the route carries
    credentials, and accepts nothing else. CONNECT always uses address type
    0x03 so the proxy does the name resolution.
    """
    try:
        sock = socket.create_connection((route.host, route.port), timeout=timeout)
    except OSError as error:
        raise SocksError(f"cannot reach SOCKS5 proxy {route.name}: {error}") from error
    try:
        methods = [0x00] + ([0x02] if route.username else [])
        sock.sendall(bytes([0x05, len(methods), *methods]))
        version, chosen = _recv_exact(sock, 2, "SOCKS5 method selection")
        if version != 0x05:
            raise SocksError(
                f"{route.name} replied 0x{version:02x} to a SOCKS5 greeting; "
                "it is not a SOCKS5 proxy")
        if chosen == 0x02:
            if not route.username:
                raise SocksError(
                    f"{route.name} demands username/password authentication but "
                    f"{PROXY_VAR} carries none")
            user = route.username.encode("utf-8")
            secret = (route.password or "").encode("utf-8")
            sock.sendall(bytes([0x01, len(user)]) + user
                         + bytes([len(secret)]) + secret)
            subver, status = _recv_exact(sock, 2, "SOCKS5 auth reply")
            if subver != 0x01 or status != 0x00:
                reason = {0x01: "bad username or password",
                          0xFF: "server refused the offered methods"}.get(
                              status, f"status 0x{status:02x}")
                raise SocksError(f"{route.name} rejected authentication: {reason}")
        elif chosen != 0x00:
            raise SocksError(
                f"{route.name} selected unusable auth method 0x{chosen:02x}")

        try:
            name = host.encode("ascii")
        except UnicodeEncodeError:
            name = host.encode("idna")
        if not 1 <= len(name) <= 255:
            raise SocksError(f"destination host {host!r} does not fit a SOCKS5 domainname")
        if not 1 <= int(port) <= 65535:
            raise SocksError(f"destination port {port} is outside 1..65535")
        sock.sendall(bytes([0x05, 0x01, 0x00, 0x03, len(name)])
                     + name + int(port).to_bytes(2, "big"))

        cver, rep, _reserved, atyp = _recv_exact(sock, 4, "SOCKS5 CONNECT reply")
        if cver != 0x05:
            raise SocksError(f"{route.name} replied 0x{cver:02x} to CONNECT")
        if rep != 0x00:
            reason = _REPLY_REASONS.get(rep, f"unknown reply code 0x{rep:02x}")
            raise SocksError(
                f"{route.name} refused CONNECT for {host}:{port}: {reason}")
        _skip_socks5_address(sock, atyp)
        # The timeout stays armed for the life of the tunnel, matching what
        # http.client does for a direct connection. Clearing it here would make
        # a silent origin hang the caller forever instead of timing out.
        return sock
    except BaseException:
        sock.close()
        raise


# --- urllib plumbing -----------------------------------------------------

def _origin_form(selector: str) -> str:
    """Tunnelled requests must be origin-form; a proxy would want absolute-form."""
    if selector.startswith("//"):
        return "/" + selector
    for scheme in ("http://", "https://"):
        if selector.lower().startswith(scheme):
            remainder = selector[len(scheme):]
            slash = remainder.find("/")
            return remainder[slash:] if slash >= 0 else "/"
    return selector or "/"


class _TunnelledHTTPConnection(http.client.HTTPConnection):
    _socks_route: ProxyRoute

    def connect(self):
        self.sock = open_tunnel(self._socks_route, self.host, self.port, self.timeout)

    def request(self, method, url, body=None, headers=None, *, encode_chunked=False):
        # `None` rather than `{}` as the default: a mutable default is shared between
        # every call. The stdlib signature says `{}`, so normalise before forwarding.
        super().request(method, _origin_form(url), body, headers if headers is not None else {},
                        encode_chunked=encode_chunked)


class _TunnelledHTTPSConnection(http.client.HTTPSConnection):
    _socks_route: ProxyRoute

    def connect(self):
        sock = open_tunnel(self._socks_route, self.host, self.port, self.timeout)
        context = getattr(self, "_context", None) or ssl.create_default_context()
        try:
            self.sock = context.wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise

    def request(self, method, url, body=None, headers=None, *, encode_chunked=False):
        super().request(method, _origin_form(url), body, headers if headers is not None else {},
                        encode_chunked=encode_chunked)


class SocksHTTPHandler(urllib.request.HTTPHandler):
    """Handle http:// by tunnelling through a SOCKS5 proxy."""

    def __init__(self, route: ProxyRoute):
        super().__init__()

        class Routed(_TunnelledHTTPConnection):
            _socks_route = route

        self._conn_class = Routed

    def http_open(self, req):
        return self.do_open(self._conn_class, req)


class SocksHTTPSHandler(urllib.request.HTTPSHandler):
    """Handle https:// by tunnelling, then wrapping the socket in TLS."""

    def __init__(self, route: ProxyRoute):
        super().__init__()

        class Routed(_TunnelledHTTPSConnection):
            _socks_route = route

        self._conn_class = Routed

    def https_open(self, req):
        return self.do_open(self._conn_class, req, context=self._context)
