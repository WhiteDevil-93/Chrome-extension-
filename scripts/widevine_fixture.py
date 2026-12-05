"""Emit a Widevine licence fixture for the JS port.

The JS side (lib/widevine-web.js) must produce the same content key the Python
path would, from the same device. This builds a licence the way a server would:
known session key, CMS key wrap, signature over the payload with the derived
MAC key. Run by tests/widevine-web.test.js; needs native-host/widevine.py and a
local .wvd (keys/ is git-ignored).
"""
import base64
import hashlib
import hmac
import json
import os
import secrets
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / 'native-host'))

import widevine as w  # noqa: E402
from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import padding as apadding  # noqa: E402
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes  # noqa: E402


def wrap_key(enc_key, plain):
    """CMS-style ECB wrap: pad with a random IV block, no PKCS#7."""
    iv = secrets.token_bytes(16)
    data = plain + iv
    enc = Cipher(algorithms.AES(enc_key), modes.ECB()).encryptor()
    # CMS unwrap in the JS/Python side drops the last block, so pad to a block
    # boundary by hand rather than with PKCS#7 (which adds a whole block).
    block = (16 - len(data) % 16) % 16
    body = data + bytes([block]) * block if block else data
    return enc.update(body) + enc.finalize()


def main():
    device_path = os.environ.get('WV_DEVICE') or str(HERE / 'keys' / 'community-android-generic-L3.wvd')
    if not Path(device_path).exists():
        print(json.dumps({'skip': f'missing device {device_path}'}))
        return

    device = w.load_device(device_path)
    raw = Path(device_path).read_bytes()

    request = secrets.token_bytes(64)
    enc_context = b'ENCRYPTION\x00' + request + (128).to_bytes(4, 'big')
    mac_context = b'AUTHENTICATION\x00' + request + (512).to_bytes(4, 'big')
    request_id = secrets.token_bytes(16)

    session_key = secrets.token_bytes(16)
    enc_key, mac_key = w.derive_keys(enc_context, mac_context, session_key)

    kid = secrets.token_bytes(16)
    content_key = secrets.token_bytes(16)
    wrapped = wrap_key(enc_key, content_key)

    # License key container + identification echo, then the signed envelope.
    container = (w.enc_len(1, kid) + w.enc_len(3, wrapped) + w.enc_varint(4, 2))
    identification = w.enc_len(3, request_id)
    payload = w.enc_len(1, identification) + w.enc_len(3, container)

    signed_body = secrets.token_bytes(0)
    signature = hmac.new(mac_key, signed_body + payload, hashlib.sha256).digest()

    session_wrapped = device['private_key'].public_key().encrypt(
        session_key,
        apadding.OAEP(mgf=apadding.MGF1(hashes.SHA1()), algorithm=hashes.SHA1(), label=None))

    licence = (
        w.enc_varint(1, 2)
        + w.enc_len(2, payload)
        + w.enc_len(3, signature)
        + w.enc_len(4, session_wrapped)
        + w.enc_len(5, signed_body)
    )

    # M-07: the fixture's stdout is captured by CI and by whoever runs it next.
    # Key material (device blob, KID, content key) leaves only when the caller
    # asks for it by env; the default payload carries fingerprints, which are
    # enough to compare without printing anything sensitive.
    reveal = os.environ.get('WV_FIXTURE_REVEAL_KEYS') == '1'
    payload = {
        'request': base64.b64encode(request).decode(),
        'requestId': base64.b64encode(request_id).decode(),
        'licence': base64.b64encode(licence).decode(),
        'expectedKeyFingerprint': hashlib.sha256(content_key.hex().encode()).hexdigest()[:16],
        'expectedKidFingerprint': hashlib.sha256(kid.hex().encode()).hexdigest()[:16],
        'pssh': base64.b64encode(b'\x08\x01\x12\x10' + b'\x11' * 16).decode(),
    }
    if reveal:
        payload['deviceBlob'] = base64.b64encode(raw).decode()
        payload['expectedKey'] = content_key.hex()
        payload['expectedKid'] = kid.hex()
    print(json.dumps(payload))


if __name__ == '__main__':
    main()
