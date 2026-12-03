"""TLS carried over the SOCKS5 tunnel, to a real certificate, on loopback.

The transport routes https:// by CONNECTing the proxy and then wrapping the
tunnel in TLS (``_socks.SocksHTTPSHandler``). What that leaves unproven until
now is the second half: that anything readable comes out the other side, and
that a certificate the machine does not trust is a named refusal rather than a
silent hang or a quietly-accepted lie.

The fixture is a real TLS origin on loopback with a certificate generated in
test for the synthetic onion name, a fake SOCKS5 proxy that pipes bytes
between client and origin after CONNECT succeeds, and one request per test:

  * pinned to the fixture CA   -> 200 with the origin's body through the tunnel
  * not pinned (system trust)  -> TransportError naming the certificate failure

The origin is dialled at 127.0.0.1 by the proxy, never by name: the onion name
travels in the CONNECT and in the TLS server_name, exactly as it would to Tor.
"""

from __future__ import annotations

import ipaddress
import select
import socket
import ssl
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import widepipe._http as http_mod
from test_socks_transport import ONION, FakeSocks
from widepipe._http import TransportError

cryptography = pytest.importorskip(
    "cryptography",
    reason="no certificate generator installed, so there is no TLS fixture to serve",
)

TLS_BODY = b"<html>synthetic onion gallery over TLS</html>"


def _make_cert_tree(tmp_path: Path) -> tuple[Path, Path]:
    """A one-shot CA and a leaf for ``ONION``, valid for one hour.

    Returns ``(leaf_key, leaf_cert, ca_cert)``. Only the CA certificate is
    handed to the client, and only as a file path: nothing in here is a secret
    that outlives the test.
    """
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    now = datetime.now(timezone.utc)
    # cryptography 49 renamed this extension class.
    ext_key_usage = getattr(x509, "ExtendedKeyUsage", None) or x509.ExtKeyUsageExtension

    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ca = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "scraper loopback CA")]))
        .issuer_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "scraper loopback CA")]))
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False
        )
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, key_cert_sign=True, crl_sign=True,
                content_commitment=False, key_encipherment=False, data_encipherment=False,
                key_agreement=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .sign(ca_key, hashes.SHA256())
    )

    leaf_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    leaf = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, ONION)]))
        .issuer_name(ca.subject)
        .public_key(leaf_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.SubjectAlternativeName([
                x509.DNSName(ONION),
                x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
            ]),
            critical=True,
        )
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()),
            critical=False,
        )
        .add_extension(
            ext_key_usage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=True,
        )
        .sign(ca_key, hashes.SHA256())
    )

    key_path = tmp_path / "leaf-key.pem"
    leaf_path = tmp_path / "leaf.pem"
    ca_path = tmp_path / "ca.pem"
    key_path.write_bytes(leaf_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ))
    leaf_path.write_bytes(leaf.public_bytes(serialization.Encoding.PEM))
    ca_path.write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    return key_path, leaf_path, ca_path


class TLSEchoOrigin:
    """A loopback HTTPS origin that answers one request per connection."""

    def __init__(self, key_path: Path, cert_path: Path):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
        context.set_servername_callback(self._note_sni)
        self.context = context
        self.hits: list[str] = []
        self.tls_versions: list[str] = []
        self.peers: list[str | None] = []
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(4)
        self.port = self._sock.getsockname()[1]
        self._thread = threading.Thread(target=self._accept, daemon=True)
        self._thread.start()

    def _note_sni(self, _tls_conn, server_name, _context):
        self.peers.append(server_name)
        return None

    def _accept(self):
        while True:
            try:
                conn, _ = self._sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn):
        try:
            with self.context.wrap_socket(conn, server_side=True) as tls_conn:
                self.tls_versions.append(tls_conn.version())
                reader = tls_conn.makefile("rb")
                self.hits.append(reader.readline().decode("latin-1").strip())
                while True:
                    raw = reader.readline()
                    if not raw or raw in (b"\r\n", b"\n"):
                        break
                tls_conn.sendall(
                    f"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                    f"Content-Length: {len(TLS_BODY)}\r\nConnection: close\r\n\r\n".encode()
                    + TLS_BODY
                )
        except (OSError, ssl.SSLError):
            pass  # a refused handshake is the client's verdict, recorded by the client

    def close(self):
        try:
            self._sock.close()
        except OSError:
            pass


class TunnellingSocks(FakeSocks):
    """The fake proxy with its answer swapped for a pipe to the real origin."""

    def __init__(self, upstream_port: int):
        super().__init__()
        self._upstream_port = upstream_port
        self.tunnels = 0

    def _serve_http(self, conn):
        """After CONNECT succeeded, move bytes. No HTTP is spoken here."""
        self.tunnels += 1
        upstream = socket.create_connection(("127.0.0.1", self._upstream_port), timeout=5)
        deadline = time.monotonic() + 10.0
        try:
            while time.monotonic() < deadline:
                readable, _, _ = select.select([conn, upstream], [], [], 0.25)
                if not readable:
                    continue
                for source in readable:
                    try:
                        payload = source.recv(8192)
                    except OSError:
                        return
                    target = upstream if source is conn else conn
                    if not payload:
                        return
                    target.sendall(payload)
        finally:
            try:
                upstream.close()
            except OSError:
                pass


@pytest.fixture(autouse=True)
def hermetic(monkeypatch):
    """No ambient proxy or CA variables, and no leftovers in the request log."""
    for var in ("ALL_PROXY", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY",
                "SSL_CERT_FILE", "SSL_CERT_DIR"):
        monkeypatch.delenv(var, raising=False)
    http_mod.REQUEST_LOG.clear()
    yield
    http_mod.REQUEST_LOG.clear()


@pytest.fixture
def tls_stack(tmp_path):
    key_path, leaf_path, ca_path = _make_cert_tree(tmp_path)
    origin = TLSEchoOrigin(key_path, leaf_path)
    proxy = TunnellingSocks(origin.port)
    yield {"origin": origin, "proxy": proxy, "ca": ca_path,
           "url": f"https://{ONION}:{origin.port}/"}
    proxy.close()
    origin.close()


def test_tls_handshake_completes_through_the_tunnel(tls_stack, monkeypatch):
    """The tunnel carries TLS, and the pinned CA is what makes it verifiable.

    ``SSL_CERT_FILE`` is read by ``ssl.create_default_context()`` when the
    connection is made, which is how a fixture CA becomes trusted for one test
    without touching production code or the machine's certificate store.
    """
    monkeypatch.setenv("SSL_CERT_FILE", str(tls_stack["ca"]))

    status, _headers, body = http_mod.request(
        "GET", tls_stack["url"], timeout=10.0, via=tls_stack["proxy"].route)

    assert status == 200
    assert body == TLS_BODY
    # CONNECT asked for the onion by name on the origin's port; nothing local
    # resolved or dialled that hostname (which would have failed outright).
    assert len(tls_stack["proxy"].connects) == 1
    assert tls_stack["proxy"].connects[0]["host"] == ONION
    assert tls_stack["proxy"].connects[0]["port"] == tls_stack["origin"].port
    assert tls_stack["proxy"].connects[0]["atyp"] == 0x03
    assert tls_stack["proxy"].tunnels == 1
    # The origin saw a real TLS session with the onion as its SNI peer.
    assert tls_stack["origin"].tls_versions[0].startswith("TLSv1.")
    assert tls_stack["origin"].peers == [ONION]
    assert len(tls_stack["origin"].hits) == 1


def test_untrusted_certificate_is_a_named_refusal(tls_stack):
    """Without the fixture CA the same tunnel fails closed, in time.

    This is the case that would hang or pass quietly if the transport wrapped
    the socket and never checked the certificate: the machine's own trust
    store does not know this CA, so verification must abort the call.
    """
    started = time.monotonic()
    with pytest.raises(TransportError) as raised:
        http_mod.request("GET", tls_stack["url"], timeout=10.0, via=tls_stack["proxy"].route)

    text = str(raised.value).lower()
    assert "certificate" in text or "cert" in text
    assert time.monotonic() - started < 10.0
    assert len(tls_stack["proxy"].connects) == 1
    assert tls_stack["origin"].hits == []


def test_https_onion_reaches_the_proxy_before_any_local_dial(tls_stack, monkeypatch):
    """Routing decision, not cryptography: the onion name never leaves locally."""
    monkeypatch.setenv("SSL_CERT_FILE", str(tls_stack["ca"]))

    http_mod.request("GET", tls_stack["url"], timeout=10.0, via=tls_stack["proxy"].route)

    assert [entry["via"] for entry in http_mod.REQUEST_LOG] == [
        f"socks5://127.0.0.1:{tls_stack['proxy'].port}"
    ]
    assert tls_stack["origin"].hits == ["GET / HTTP/1.1"]
