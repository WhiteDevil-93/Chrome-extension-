"""Operator-supplied ClearKey licence client.

Personal/offline authorized testing only; no redistribution of decrypted
output. Operator warrants entitlement for configured targets. Core ships no
device material and no live licence implementation.

This client is for a DASH service whose player uses EME ClearKey, not
Widevine: the licence POST carries a JSON key request with an
`application/octet-stream` content type, and the reply is a JSON key set. It
does not sign a CDM challenge, does not use a `.wvd`, and does not unwrap
anything — the service returns the content key itself.

Env contract:
  WIDEPIPE_ENABLE_LIVE_PATH=1   opt-in gate; without it the client refuses.
  WIDEPIPE_CSRF_TOKEN           optional per-page-session CSRF token. The
                                service rotates it; a denial names the missing
                                or stale token. A `x-csrf-token` already in
                                ctx.session_headers is used when the env var is
                                absent.

The response's KID must match the requested KID. A mismatch is a refusal, not
a key set.
"""

from __future__ import annotations

import base64
import json
import os
from urllib.parse import urlsplit
from uuid import UUID

from widepipe.guardrails import require_opt_in
from widepipe.seams import AcquireContext, Device, SignedMessage

ENV_OPT_IN = "WIDEPIPE_ENABLE_LIVE_PATH"
ENV_CSRF = "WIDEPIPE_CSRF_TOKEN"

__all__ = ["ClearKeyLicenceClient", "ClearKeyProvider", "LICENCE_CLIENT", "PROVIDER"]


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _unb64url(value: str) -> bytes:
    padded = value + "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(padded.encode("ascii"))


def _hex16(value: str) -> str | None:
    try:
        raw = _unb64url(value)
    except (ValueError, base64.binascii.Error):
        return None
    return raw.hex() if len(raw) == 16 else None


class ClearKeyLicenceClient:
    """Posts the captured ClearKey key request shape and returns the key set."""

    name = "clearkey"

    def acquire(self, challenge: bytes, kid: UUID,
                ctx: AcquireContext) -> SignedMessage:
        require_opt_in("ClearKey licence exchange", ENV_OPT_IN)

        # The exact shape the service's own player sends: 54 bytes for one
        # 16-byte KID, no whitespace, `temporary` type.
        body = json.dumps(
            {"kids": [_b64url(kid.bytes)], "type": "temporary"},
            separators=(",", ":"),
        ).encode("ascii")

        if ctx.dry_run:
            # Zero egress: the request is built and the KID is proven
            # encodable, but nothing leaves the process.
            return SignedMessage(payload=body, keys=(), label="clearkey")

        from widepipe._http import request as _request
        from widepipe.targets import assert_allowed, redirect_allower

        assert_allowed(ctx.licence_url, ctx.targets)
        headers = dict(ctx.session_headers or {})
        headers["Content-Type"] = "application/octet-stream"
        headers.setdefault("Accept", "*/*")
        parsed = urlsplit(ctx.licence_url)
        headers.setdefault("Origin", f"{parsed.scheme}://{parsed.netloc}")

        csrf = (
            os.environ.get(ENV_CSRF)
            or headers.get("x-csrf-token")
            or headers.get("X-CSRF-Token")
        )
        if csrf:
            headers["x-csrf-token"] = csrf

        status, _headers, payload = _request(
            "POST", ctx.licence_url,
            headers=headers, body=body, timeout=10.0,
            is_allowed=redirect_allower(ctx.targets),
        )
        if status != 200:
            raise RuntimeError(
                f"ClearKey licence endpoint returned {status}. A 403 usually "
                f"means a stale {ENV_CSRF} or a rotated session; recapture from "
                "the page's own licence request. It can also be a Cloudflare "
                "UA/session binding: a cf_clearance captured under a different "
                "User-Agent answers 403 even with a fresh token."
            )

        try:
            reply = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RuntimeError(f"ClearKey licence reply is not JSON: {error}") from error
        if not isinstance(reply, dict):
            raise RuntimeError("ClearKey licence reply is not a JSON object")

        keys: list[tuple[str, str]] = []
        for entry in reply.get("keys") or []:
            if not isinstance(entry, dict):
                continue
            if entry.get("kty") not in (None, "oct"):
                continue
            kid_hex = _hex16(str(entry.get("kid", "")))
            key_hex = _hex16(str(entry.get("k", "")))
            if kid_hex and key_hex:
                keys.append((kid_hex, key_hex))
        if not keys:
            raise RuntimeError("ClearKey licence reply carried no usable CONTENT keys")

        requested = kid.hex.lower()
        matching = [pair for pair in keys if pair[0] == requested]
        if not matching:
            raise RuntimeError(
                f"requested KID {kid} not present in the ClearKey reply "
                "(refused or wrong key id)"
            )
        return SignedMessage(payload=body, keys=tuple(matching), label="clearkey")


class ClearKeyProvider:
    """A device-free provider: ClearKey has no CDM and needs no `.wvd`."""

    name = "clearkey"

    def provide(self) -> Device:
        require_opt_in("ClearKey provider", ENV_OPT_IN)
        return Device(handle=None, label="clearkey")


LICENCE_CLIENT = ClearKeyLicenceClient()
PROVIDER = ClearKeyProvider()
