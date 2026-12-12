#!/usr/bin/env python3
"""Local loopback fixture for the Widevine licence pipeline.

Mimics the routes of the shaka demo proxy (cwip-shaka-proxy.appspot.com)
and always answers 200 with a synthetic licence. The licence is built from
the *challenge itself*: the fixture decodes the SignedMessage, keeps the
same request bytes/contexts and request_id, and issues a licence signed
with a key bound to those same contexts, so the client's parse_license()
verification passes end to end. Keys are synthetic: this proves the
pipeline, not trust in key material.

Routes (loopback only):
  GET  /          -> 200 {"status":"200","message":"Pong!"}
  GET  /no_auth   -> 200 {"status":"200","message":"Pong!"}
  POST /no_auth   -> 200 with the licence body (raw bytes)

Session enforcement (opt-in, so the toy always-200 default stays):
  --require-session            POST /no_auth demands X-Fixture-Session
  --session TOKEN[:EXPIRY]     a token the fixture will accept; EXPIRY is an
                               epoch second, omitted means --session-ttl from now,
                               and `0` mints one already expired
  --session-ttl SECONDS        default 3600

A denied POST is a real 401 with a JSON body and **no licence bytes**; the
health routes stay 200 so a probe can tell "up" from "authorised".

Usage: python fixtures/licence_fixture.py [--host 127.0.0.1] [--port 14431]
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
# M-141: appended, not inserted at sys.path[0]. Inserting put the repo and
# native-host ahead of the stdlib and site-packages, so any module name they
# share shadowed the real one. Append keeps the imports resolvable and the
# interpreter's own precedence intact.
sys.path.append(str(REPO))
sys.path.append(str(REPO / 'native-host'))

import widevine as w  # noqa: E402
from cryptography.hazmat.primitives import hashes, padding  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import padding as apadding  # noqa: E402
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes  # noqa: E402

KEYS_DIR = Path(os.environ.get('ABLIERATED_KEYS_DIR') or REPO / 'keys')
REQUIRE_SESSION = False
# token -> expiry epoch. Populated from --session; empty in toy mode.
SESSIONS: dict[str, float] = {}


def _wrap_content_key(enc_key: bytes, content_key: bytes, iv: bytes) -> bytes:
    padding_obj = padding.PKCS7(128).padder()
    body = padding_obj.update(content_key) + padding_obj.finalize()
    enc = Cipher(algorithms.AES(enc_key), modes.CBC(iv)).encryptor()
    return enc.update(body) + enc.finalize()


def device_for_client_id(client_id: bytes):
    """The device blob whose client_id matches the one in the challenge.

    The mount is read-only; the check is an exact byte-for-byte match, so a
    challenge that cannot be matched is refused loudly rather than wrapped
    with the wrong key.
    """
    if not KEYS_DIR.is_dir():
        raise FileNotFoundError(f'keys dir missing: {KEYS_DIR}')
    for path in sorted(KEYS_DIR.glob('*.wvd')):
        device = w.load_device(str(path))
        if device['client_id'] == client_id:
            return device
    # Name the world state, not just the miss: the mounted set is what a local
    # operator needs to see, and the CI step is named inline so the error alone
    # is self-serving. The resolver stays single-source (no second mount), so
    # which identity signs a challenge is never ambiguous.
    mounted = sorted(path.name for path in KEYS_DIR.glob('*.wvd'))
    # M-140: the 500 body is read by the client, and a long mounted list made
    # the diagnostic a payload. Five names and a count say the same thing.
    shown = ", ".join(mounted[:5]) or "none"
    if len(mounted) > 5:
        shown += f", +{len(mounted) - 5} more"
    raise ValueError(
        'challenge client_id matches no mounted device blob '
        f'(mounted: {shown}; CI copies '
        'fixtures/ci-test-device.wvd into keys/ before boot - see fixtures/README.md)'
    )


def licence_from_challenge(challenge: bytes) -> tuple[bytes, dict]:
    """Build a licence the way a licence server answers, from the challenge.

    The licence echoes the challenge's own request_id and binds to the
    same ENCRYPTION/AUTHENTICATION contexts, so the client only has to
    RSA-decrypt the session key and reuse its own verify path.
    """
    signed = w.decode_message(challenge)
    msg_type = w.fint(signed, 1)
    if msg_type != 1:  # LICENSE_REQUEST
        raise ValueError(f'fixture received a non-challenge: type {msg_type}')

    request = w.fbytes(signed, 2)
    request_fields = w.decode_message(request)
    content_id_fields = w.decode_message(w.fbytes(request_fields, 2))
    pssh_block_fields = w.decode_message(w.fbytes(content_id_fields, 1))
    request_id = w.fbytes(pssh_block_fields, 3)

    enc_context, mac_context = w.derive_context(request)

    session_key = secrets.token_bytes(16)
    enc_key, mac_key = w.derive_keys(enc_context, mac_context, session_key)

    # The kid must be the one the challenge itself declared — the client
    # checks the keys back against the manifest's requested kid.
    pssh_data = w.fbytes(pssh_block_fields, 1)
    declared_kids = w.pssh_kids(pssh_data)
    if not declared_kids:
        raise ValueError('challenge carries no kid')
    kid = bytes.fromhex(declared_kids[0])
    content_key = secrets.token_bytes(16)
    iv = secrets.token_bytes(16)
    wrapped = _wrap_content_key(enc_key, content_key, iv)

    container = (w.enc_len(1, kid) + w.enc_len(2, iv) + w.enc_len(3, wrapped) + w.enc_varint(4, 2))
    identification = w.enc_len(1, request_id)
    payload = w.enc_len(1, identification) + w.enc_len(3, container)

    signature = hmac.new(mac_key, payload, hashlib.sha256).digest()

    # The session key the client will RSA-decrypt; RSA-wrap it with the
    # device blob's public key exactly as a server does with its own.
    client_id = w.fbytes(request_fields, 1)
    device = device_for_client_id(client_id)
    session_wrapped = device['private_key'].public_key().encrypt(
        session_key,
        apadding.OAEP(mgf=apadding.MGF1(hashes.SHA1()), algorithm=hashes.SHA1(), label=None),
    )

    licence = (
        w.enc_varint(1, 2)  # LICENSE
        + w.enc_len(2, payload)
        + w.enc_len(3, signature)
        + w.enc_len(4, session_wrapped)
        + w.enc_len(5, b'')
    )
    return licence, {
        'request_id': request_id,
        'enc_context': enc_context,
        'mac_context': mac_context,
    }


class FixtureHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'licence-fixture/1.0'

    def _pong(self):
        body = json.dumps({'status': '200', 'message': 'Pong!'}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        p = self.path.split('?')[0].rstrip('/')
        if p in ('', '/no_auth'):
            self._pong()
        else:
            self.send_error(404, 'Not Found')

    def _deny(self, why: str) -> None:
        # No licence bytes on denial, and a matching Content-Length: a short
        # body here reads as IncompleteRead at the client, not as a refusal.
        body = json.dumps({'status': '401', 'reason': why}).encode()
        self.send_response(401)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _session_problem(self) -> str | None:
        """None when the request may have a licence, else the reason."""
        if not REQUIRE_SESSION:
            return None
        token = (self.headers.get('X-Fixture-Session') or '').strip()
        if not token:
            return 'missing session'
        exp = SESSIONS.get(token)
        if exp is None:
            return 'unknown session'
        if exp <= time.time():
            return 'expired session'
        return None

    def do_POST(self):
        p = self.path.split('?')[0].rstrip('/')
        if p != '/no_auth':
            self.send_error(404, 'Not Found')
            return
        problem = self._session_problem()
        if problem:
            self._deny(problem)
            return
        length = int(self.headers.get('Content-Length', 0) or 0)
        body = self.rfile.read(length)
        try:
            licence, _contexts = licence_from_challenge(body)
        except Exception as exc:
            self.send_error(500, 'fixture internal error: ' + str(exc)[:180])
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(len(licence)))
        self.end_headers()
        self.wfile.write(licence)

    def log_message(self, fmt, *args):
        pass


def serve(host: str, port: int) -> None:
    server = ThreadingHTTPServer((host, port), FixtureHandler)
    print(f'licence fixture listening on http://{host}:{port}', flush=True)
    server.serve_forever()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', default=14431, type=int)
    parser.add_argument('--require-session', action='store_true')
    parser.add_argument('--session', action='append', default=[])
    parser.add_argument('--session-ttl', type=float, default=3600)
    args = parser.parse_args()

    global REQUIRE_SESSION
    REQUIRE_SESSION = args.require_session
    now = time.time()
    for spec in args.session:
        token, _, expiry = spec.partition(':')
        if not token:
            continue
        SESSIONS[token] = float(expiry) if expiry else now + args.session_ttl
    if REQUIRE_SESSION:
        print('session required; tokens: ' + ', '.join(
            f'{t} ({"expired" if e <= now else "valid"})' for t, e in SESSIONS.items()),
            flush=True)
    serve(args.host, args.port)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
