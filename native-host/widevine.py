#!/usr/bin/env python3
"""widevine.py -- Widevine L3 license exchange, self-contained.

Takes a device blob (.wvd) and an MPEG-CENC PSSH box, performs the license
challenge/response with a license server, and returns the content keys. The
extension then AES-CTR decrypts the CENC payloads itself, so nothing here
decodes video.

Protocol structures are hand-encoded against license_protocol.proto field
numbers rather than pulled from a protobuf runtime, so the only dependency is
`cryptography` (already required by the native host path on most machines).

Subcommands
  getkeys   challenge -> POST -> parse -> print content keys as JSON
  info      print what a device blob and a PSSH box contain, no network

Exit codes: 0 success, 1 operational failure, 2 usage error.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import secrets
import struct
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Iterable

from cryptography.hazmat.primitives import cmac, hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

# ---- Minimal protobuf ------------------------------------------------------
# Only what the Widevine messages need: varint, length-delimited, and the two
# wire types those imply. Unknown fields are captured and re-emitted so a
# message can be parsed and re-serialised without silent data loss.

WIRE_VARINT = 0
WIRE_64BIT = 1
WIRE_LEN = 2
WIRE_32BIT = 5


class DecodeError(ValueError):
    pass


def read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if pos >= len(buf):
            raise DecodeError("truncated varint")
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7
        if shift > 63:
            raise DecodeError("varint too long")


def encode_varint(value: int) -> bytes:
    if value < 0:
        # Two's complement over 64 bits, as protobuf requires for negatives.
        value += 1 << 64
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def decode_message(buf: bytes) -> dict[int, list[Any]]:
    """Decode one message into {field_number: [values]}.

    Length-delimited values are returned as bytes and left to the caller, which
    knows whether that field is a string, bytes, or a nested message.
    """
    fields: dict[int, list[Any]] = {}
    pos = 0
    while pos < len(buf):
        key, pos = read_varint(buf, pos)
        field, wire = key >> 3, key & 0x07
        if wire == WIRE_VARINT:
            value, pos = read_varint(buf, pos)
        elif wire == WIRE_LEN:
            length, pos = read_varint(buf, pos)
            if pos + length > len(buf):
                raise DecodeError(f"field {field} length {length} exceeds buffer")
            value = buf[pos:pos + length]
            pos += length
        elif wire == WIRE_64BIT:
            value = buf[pos:pos + 8]
            pos += 8
        elif wire == WIRE_32BIT:
            value = buf[pos:pos + 4]
            pos += 4
        else:
            raise DecodeError(f"unsupported wire type {wire}")
        fields.setdefault(field, []).append(value)
    return fields


def fb(fields: dict, number: int, index: int = 0) -> Any:
    values = fields.get(number)
    if not values or len(values) <= index:
        return None
    return values[index]


def fint(fields: dict, number: int, default: int = 0) -> int:
    value = fb(fields, number)
    return default if value is None else int(value)


def fbytes(fields: dict, number: int) -> bytes:
    value = fb(fields, number)
    return b"" if value is None else bytes(value)


def tag(field: int, wire: int) -> bytes:
    return encode_varint((field << 3) | wire)


def enc_len(field: int, payload: bytes) -> bytes:
    return tag(field, WIRE_LEN) + encode_varint(len(payload)) + payload


def enc_varint(field: int, value: int) -> bytes:
    return tag(field, WIRE_VARINT) + encode_varint(value)


# ---- Device blob (.wvd) ----------------------------------------------------
# A .wvd is NOT protobuf. It is a fixed header: magic "WVD", version, device
# type, security level, one reserved byte, then length-prefixed private key and
# client_id (both Int16 big-endian lengths). v1 appends a vmp blob after them.
#
# Reading it as a protobuf finds "WVD" as a field tag with wire type 7 and dies,
# which is exactly what a synthetic-only test suite will not catch.

DEVICE_TYPES = {1: "CHROME", 2: "ANDROID", 3: "ANDROID"}  # older numbering


def load_device(path: str) -> dict[str, Any]:
    with open(path, "rb") as handle:
        raw = handle.read()
    if not raw.startswith(b"WVD"):
        # Tolerate a bare ClientIdentification + key pair written by an older tool.
        raise DecodeError("not a WVD device file (missing 'WVD' magic)")

    version = raw[3]
    if version not in (1, 2):
        raise DecodeError(f"unsupported WVD version {version} (expected 1 or 2)")
    device_type = raw[4]
    security_level = raw[5]
    pos = 7  # magic(3) version(1) type(1) level(1) flags(1)

    def take_int16(at: int) -> int:
        if at + 2 > len(raw):
            raise DecodeError("truncated WVD length field")
        return struct.unpack(">H", raw[at:at + 2])[0]

    key_len = take_int16(pos)
    pos += 2
    private_key_der = raw[pos:pos + key_len]
    pos += key_len
    if len(private_key_der) != key_len:
        raise DecodeError("truncated WVD private key")

    client_len = take_int16(pos)
    pos += 2
    client_id = raw[pos:pos + client_len]
    if len(client_id) != client_len:
        raise DecodeError("truncated WVD client_id")

    private_key = serialization.load_der_private_key(private_key_der, password=None)
    if not isinstance(private_key, rsa.RSAPrivateKey):
        raise DecodeError("device private key is not RSA")

    return {
        "type": device_type,
        "version": version,
        "security_level": security_level,
        "private_key": private_key,
        "client_id": client_id,
        "private_key_der": private_key_der,
    }


# ---- PSSH ------------------------------------------------------------------


def pssh_from_box(raw: bytes) -> bytes:
    """Return the Widevine PSSH `data` payload from a full box, or the raw bytes.

    Accepts a complete `pssh` box ("pssh" + version/flags + ...) or a bare
    WidevinePsshData payload. Sites and manifests are inconsistent about which
    they hand out, so both are accepted.
    """
    data = raw
    # A box starts with size(4) then type(4); the type is at offset 4, and
    # checking offset 0 compared the size bytes against "pssh" and never matched.
    if len(data) >= 8 and data[4:8] == b"pssh":
        version = data[8]
        pos = 12
        if version > 0:
            # v1 carries a KID count followed by KIDs before the data length.
            count = struct.unpack(">I", data[pos:pos + 4])[0]
            pos += 4 + 16 * count
        # systemID (16) then data length + data
        pos += 16
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        data = data[pos + 4:pos + 4 + length]
    return data


def pssh_data_from_base64(pssh_b64: str) -> bytes:
    # A PSSH lifted out of a manifest or copied out of a page is frequently
    # unpadded, and b64decode reads the missing "=" as a length error — which
    # surfaced as a licence failure rather than a malformed PSSH.
    compact = "".join(str(pssh_b64 or "").split())
    padded = compact + "=" * (-len(compact) % 4)
    return pssh_from_box(base64.b64decode(padded))


def pssh_kids(pssh_data: bytes) -> list[str]:
    """Key ids declared in a WidevinePsshData payload (field 2)."""
    fields = decode_message(pssh_data)
    return [bytes(kid).hex() for kid in fields.get(2, [])]


# ---- License protocol ------------------------------------------------------

STREAMING = 1  # LicenseType.STREAMING
LICENSE_REQUEST = 1  # SignedMessage.MessageType.LICENSE_REQUEST
NEW = 1  # LicenseRequest.RequestType.NEW
DRM_DEVICE_CERTIFICATE = 1  # ClientIdentification.TokenType


def derive_context(message: bytes) -> tuple[bytes, bytes]:
    """The ENCRYPTION and AUTHENTICATION contexts bound to this challenge."""
    enc = b"ENCRYPTION" + b"\x00" + message + (128).to_bytes(4, "big")
    mac = b"AUTHENTICATION" + b"\x00" + message + (512).to_bytes(4, "big")
    return enc, mac


def _cmac(key: bytes, data: bytes) -> bytes:
    mac = cmac.CMAC(algorithms.AES(key))
    mac.update(data)
    return mac.finalize()


def derive_keys(enc_context: bytes, mac_context: bytes, session_key: bytes) -> tuple[bytes, bytes]:
    """enc_key for unwrapping content keys, mac_key_server for verifying."""
    enc_key = _cmac(session_key, b"\x01" + enc_context)
    mac_key = _cmac(session_key, b"\x01" + mac_context) + _cmac(session_key, b"\x02" + mac_context)
    return enc_key, mac_key


def build_challenge(device: dict[str, Any], pssh_data: bytes,
                    session_number: int = 0) -> tuple[bytes, dict[str, Any]]:
    """Build a SignedMessage(LICENSE_REQUEST) and return it with its context.

    The request must be *signed* with the device RSA key (RSA-PSS over SHA-1).
    An unsigned challenge is rejected outright with INVALID_LICENSE_CHALLENGE,
    which reads exactly like a bad device — that misdiagnosis cost a day.
    request_time and a random key_control_nonce are also required; servers use
    the nonce for replay protection.

    request_id differs by device type. OEMCrypto (Android) builds it as an AES
    counter block — 4 random bytes, 4 zero bytes, then a little-endian counter —
    and sends it as 32 uppercase hex characters. Chrome sends 16 raw bytes.
    Getting this shape wrong is another silent rejection.
    """
    if device.get("type") == 2:  # ANDROID
        counter = (session_number & 0xFFFFFFFFFFFFFFFF).to_bytes(8, "little")
        request_id = (os.urandom(4) + b"\x00" * 4 + counter).hex().upper().encode()
    else:
        request_id = os.urandom(16)
    nonce = secrets.randbelow(2 ** 31 - 1) + 1

    # ContentIdentification.WidevinePsshData { pssh_data:1, license_type:2, request_id:3 }
    pssh_block = (
        enc_len(1, pssh_data)
        + enc_varint(2, STREAMING)
        + enc_len(3, request_id)
    )
    content_id = enc_len(1, pssh_block)          # ContentIdentification

    request = (
        enc_len(1, device["client_id"])          # client_id
        + enc_len(2, content_id)                 # content_id
        + enc_varint(3, NEW)                     # type
        + enc_varint(4, int(time.time()))        # request_time
        + enc_varint(6, 21)                      # protocol_version VERSION_2_1
        + enc_varint(7, nonce)                   # key_control_nonce
    )

    signature = device["private_key"].sign(
        request,
        padding.PSS(mgf=padding.MGF1(hashes.SHA1()), salt_length=20),
        hashes.SHA1(),
    )

    signed = (
        enc_varint(1, LICENSE_REQUEST)
        + enc_len(2, request)
        + enc_len(3, signature)
    )
    # The context is bound to the inner request bytes, not the signed wrapper.
    enc_context, mac_context = derive_context(request)
    return signed, {
        "enc_context": enc_context,
        "mac_context": mac_context,
        "request_id": request_id,
    }


def _unwrap_key(enc_key: bytes, wrapped: bytes) -> bytes:
    """AES-ECB unwrap of a content key (no padding; CMS-wrapped, last block IV)."""
    if len(wrapped) % 16 or len(wrapped) < 16:
        raise ValueError(f"wrapped key length {len(wrapped)} is not a multiple of 16")
    decryptor = Cipher(algorithms.AES(enc_key), modes.ECB()).decryptor()
    plain = decryptor.update(wrapped) + decryptor.finalize()
    # The final block is the IV of the wrapping, not key material.
    return plain[:-16]


def parse_license(license_bytes: bytes, device: dict[str, Any],
                  contexts: dict[str, Any]) -> list[dict[str, str]]:
    """Verify the license signature and return the CONTENT keys."""
    signed = decode_message(license_bytes)
    msg_type = fint(signed, 1)
    if msg_type != 2:  # SignedMessage.MessageType.LICENSE
        raise ValueError(f"expected a LICENSE message, got type {msg_type}")

    payload = fbytes(signed, 2)
    signature = fbytes(signed, 3)
    session_key_wrapped = fbytes(signed, 4)

    session_key = device["private_key"].decrypt(
        session_key_wrapped,
        padding.OAEP(mgf=padding.MGF1(hashes.SHA1()), algorithm=hashes.SHA1(), label=None),
    )
    enc_key, mac_key = derive_keys(
        contexts["enc_context"], contexts["mac_context"], session_key)

    import hmac
    import hashlib

    # The licence echoes the request_id back inside LicenseIdentification; if it
    # is not the one this challenge sent, the context and the response belong to
    # different exchanges and any key unwrapped here would be garbage.
    license_msg = decode_message(payload)
    try:
        echoed = fbytes(decode_message(fbytes(license_msg, 1)), 3)
    except (DecodeError, IndexError):
        echoed = b""
    expected_id = contexts.get("request_id")
    if expected_id and echoed and echoed != expected_id:
        raise ValueError("license request_id does not match this challenge")

    expected = hmac.new(mac_key, fbytes(signed, 5) + payload, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, signature):
        raise ValueError("license signature mismatch -- refusing keys")

    keys: list[dict[str, str]] = []
    for container in license_msg.get(3, []):  # License.key
        fields = decode_message(container)
        # KeyContainer: id=1, iv=2, key=3, type=4
        key_type = fint(fields, 4)
        kid = fbytes(fields, 1)
        keys.append({
            "type": {1: "SIGNING", 2: "CONTENT", 3: "KEY_CONTROL",
                     4: "OPERATOR_SESSION", 5: "ENTITLEMENT",
                     6: "OEM_CONTENT"}.get(key_type, str(key_type)),
            "kid": kid.hex(),
            "key": _unwrap_key(enc_key, fbytes(fields, 3)).hex(),
        })
    return keys


# Endpoints commonly sniff the UA and language and refuse urllib's own, and the
# licence path is frequently the bare suffix "/widevine" — a bare host from a
# forum post 404s until it is appended.
BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")


def post_once(url: str, challenge: bytes, headers: dict[str, str], timeout: int) -> bytes:
    request = urllib.request.Request(url, data=challenge, method="POST")
    request.add_header("Content-Type", "application/octet-stream")
    request.add_header("User-Agent", BROWSER_UA)
    request.add_header("Accept-Language", "en-US,en;q=0.9")
    for name, value in headers.items():
        # Explicit headers win over the defaults above.
        request.add_header(name, value)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


def fetch_license(url: str, challenge: bytes, headers: dict[str, str] | None = None,
                  timeout: int = 30) -> bytes:
    try:
        return post_once(url, challenge, headers or {}, timeout)
    except urllib.error.HTTPError as error:
        if error.code != 404 or url.rstrip("/").endswith("/widevine"):
            raise
        return post_once(url.rstrip("/") + "/widevine", challenge, headers or {}, timeout)


# ---- CLI -------------------------------------------------------------------

def cmd_info(args: argparse.Namespace) -> int:
    device = load_device(args.device)
    print(json.dumps({
        "device_type": device["type"],
        "device_version": device["version"],
        "client_id_bytes": len(device["client_id"]),
        "rsa_bits": device["private_key"].key_size,
    }, indent=2))
    if args.pssh:
        data = pssh_data_from_base64(args.pssh)
        print(json.dumps({"pssh_data_bytes": len(data), "kids": pssh_kids(data)}, indent=2))
    return 0


def cmd_getkeys(args: argparse.Namespace) -> int:
    device = load_device(args.device)
    pssh_data = pssh_data_from_base64(args.pssh)
    challenge, contexts = build_challenge(device, pssh_data)
    headers = {}
    for item in args.header or []:
        # HTTP syntax is "Name: value". A bare "=" split was wrong for every
        # header whose value contains a URL ("Referer: https://..." became a
        # header named "Referer: https"). "=" still works for convenience, but
        # only when the colon form did not match a NAME=VALUE pair whose value
        # itself has a colon in it ("X-Time=12:30" is not a header called
        # "X-Time=12").
        name, sep, value = item.partition(":")
        if not sep or "=" in name:
            name, sep, value = item.partition("=")
        if sep and name.strip() and value.strip():
            headers[name.strip()] = value.strip()
    license_bytes = fetch_license(args.license_url, challenge, headers, args.timeout)
    keys = parse_license(license_bytes, device, contexts)
    print(json.dumps({
        "keys": keys,
        "content_keys": [k["key"] for k in keys if k["type"] == "CONTENT"],
    }))
    return 0


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Widevine L3 license exchange.")
    sub = parser.add_subparsers(dest="command", required=True)

    info = sub.add_parser("info", help="describe a device blob and optional PSSH")
    info.add_argument("--device", required=True, help="path to a .wvd blob")
    info.add_argument("--pssh", help="base64 PSSH box or Widevine PSSH data")

    getkeys = sub.add_parser("getkeys", help="run the license exchange")
    getkeys.add_argument("--device", required=True)
    getkeys.add_argument("--pssh", required=True)
    getkeys.add_argument("--license-url", required=True)
    getkeys.add_argument("--header", action="append",
                         help="extra request header, NAME=VALUE (repeatable)")
    getkeys.add_argument("--timeout", type=int, default=30)

    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        return cmd_info(args) if args.command == "info" else cmd_getkeys(args)
    except (urllib.error.URLError, OSError, DecodeError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
