#!/usr/bin/env python3
"""Mint the synthetic CI-only device blob (fixtures/ci-test-device.wvd).

Committed next to the fixture on purpose: `keys/*.wvd` is git-ignored, so a
fresh CI clone has no device to point the smoke test at. This blob is
SYNTHETIC (fresh RSA key, never provisioned, never sent to a real service) —
it proves the fixture's pipeline surface, not key material. Regenerate with:

    C:/Python314/python.exe fixtures/mint_ci_device.py   # writes fixtures/ci-test-device.wvd
"""
from __future__ import annotations

import os
import struct
import sys
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "native-host"))
import widevine as w  # noqa: E402  (only for the WVD layout constants' sake)


def main() -> int:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    der = key.private_bytes(
        serialization.Encoding.DER,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    pem = key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    # ClientIdentification { client_id:1, token:2 { token_type:1, certificate:2, signature:3 } }
    client_id_bytes = os.urandom(16)
    sig = key.sign(pem, padding.PKCS1v15(), hashes.SHA256())
    token = (b"\x08\x01" + w.enc_len(2, pem) + w.enc_len(3, sig))
    client_id = w.enc_len(1, client_id_bytes) + w.enc_len(2, token)

    blob = (
        b"WVD"
        + bytes([2, 1, 3, 0])  # version=2, type=CHROME, security_level=3, flags=0
        + struct.pack(">H", len(der)) + der
        + struct.pack(">H", len(client_id)) + client_id
    )
    out = HERE / "ci-test-device.wvd"
    out.write_bytes(blob)
    # Prove the roundtrip before trusting the file.
    loaded = w.load_device(str(out))
    assert loaded["client_id"] == client_id
    print(f"wrote {out} ({len(blob)} bytes); load_device roundtrip ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
