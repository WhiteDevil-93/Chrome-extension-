"""Operator-supplied live device/licence plugin for widepipe.

Personal/offline authorized testing only; no redistribution of decrypted
output. Operator warrants entitlement for configured targets. Core ships no
device material and no live licence implementation.

This plugin is the one thing the "core ships no device material" claim
defers to. It is fail-closed: every path refuses before it produces anything
an operator has not opted into.

Env contract:
  WIDEPIPE_ENABLE_LIVE_PATH=1   opt-in gate; without it, both the provider and
                               the licence client refuse with GuardrailError.
  WIDEPIPE_WVD_PATH             path to an operator-supplied .wvd file.
                               Alias accepted: WIDEPIPE_CDM_DEVICE.

The operator must have supplied the .wvd lawfully. See keys/README.md for the
current community blobs (both refused by the licence server — do not treat
them as anything other than a test fixture).

Keys are never logged and never echoed through the harness's log redaction.
"""

from __future__ import annotations

import os
from pathlib import Path
from uuid import UUID

from widepipe.guardrails import require_opt_in
from widepipe.pssh import WIDEVINE_SYSTEM_ID
from widepipe.seams import (
    AcquireContext,
    Device,
    NoDeviceConfigured,
    SignedMessage,
)

# The live-plugin POST ships the challenge bytes with an explicit
# application/octet-stream content type in both configured styles. Raw
# challenge bytes and octet-stream are both "the bytes, spelled out" - the
# explicit content type is what makes a proxied or service endpoint know it
# is a protobuf body, not a form submission. Any unknown style name configured
# by an operator still lands on the same octet-stream type rather than a
# urllib-implied default.
CONTENT_TYPE_FOR = {
    "raw": "application/octet-stream",
    "octet-stream": "application/octet-stream",
}

ENV_OPT_IN = "WIDEPIPE_ENABLE_LIVE_PATH"
ENV_WVD_PATH = "WIDEPIPE_WVD_PATH"
ENV_WVD_ALIAS = "WIDEPIPE_CDM_DEVICE"

__all__ = ["PROVIDER", "LICENCE_CLIENT", "NoDeviceConfigured"]


def _resolve_device_path() -> Path:
    """The device path. Provider and licence client share this resolution;
    the handle is never trusted across the seam."""
    raw = os.environ.get(ENV_WVD_PATH) or os.environ.get(ENV_WVD_ALIAS)
    if not raw:
        raise NoDeviceConfigured(
            f"Set {ENV_WVD_PATH} (or {ENV_WVD_ALIAS}) to your operator-supplied "
            ".wvd file. See keys/README.md for how device material is obtained."
        )
    device_path = Path(raw).expanduser()
    if not device_path.is_file():
        raise NoDeviceConfigured(f"device file not found: {device_path}")
    return device_path.resolve()


def _open_cdm(device_path: Path):
    from pywidevine.cdm import Cdm
    from pywidevine.device import Device as PyDevice

    cdm = Cdm.from_device(PyDevice.load(str(device_path)))
    session_id = cdm.open()
    return cdm, session_id


def _is_wellformed_signed_request(challenge: bytes) -> bool:
    """Cheap structural check, not a full parse: caller-supplied bytes that
    really are a CDM-signed SignedMessage (parses, carries a `msg` field) win as-is.
    Anything else is rebuilt from the device."""
    from pywidevine.license_protocol_pb2 import SignedMessage as LpSignedMessage

    if len(challenge) < 64:
        return False
    try:
        msg = LpSignedMessage()
        msg.ParseFromString(challenge)
    except Exception:
        return False
    if not msg.HasField("msg"):
        return False
    return msg.ByteSize() > 0


class LiveCdmProvider:
    """Returns a handle to an operator-supplied device file.

    The handle is the absolute path string. Core only checks that a provider
    returned a handle; it never reads it. The licence client re-derives the
    path from env, never from this handle.
    """

    def provide(self) -> Device:
        require_opt_in("live CDM provider", ENV_OPT_IN)
        device_path = _resolve_device_path()
        return Device(handle=str(device_path), label=device_path.name)


class LiveLicenceClient:
    """Signs a challenge with the operator's device and performs the
    authenticated licence exchange via the session context core provides.

    The `challenge` argument is honoured when it is a genuine CDM-signed
    blob (a well-formed SignedMessage with a `msg` field). Core's default
    placeholder (`b"synthetic-challenge"`) fails the structural check and is
    rebuilt from the device.
    """

    def acquire(self, challenge: bytes, kid: UUID, ctx: AcquireContext) -> SignedMessage:
        require_opt_in("live CDM licence exchange", ENV_OPT_IN)
        device_path = _resolve_device_path()

        cdm, session_id = _open_cdm(device_path)
        try:
            # The stream's real PSSH wins over one synthesised from the KID
            # alone: some licence servers validate the PSSH data the manifest
            # actually carried. A malformed caller PSSH falls back to the
            # synthesized box rather than failing the exchange.
            pssh = None
            caller_pssh = (ctx.metadata or {}).get("pssh_b64")
            if caller_pssh:
                try:
                    from pywidevine.pssh import PSSH
                    pssh = PSSH(str(caller_pssh))
                except Exception:
                    pssh = None
            if pssh is None:
                pssh = _pssh_for(kid)
            real_challenge = cdm.get_license_challenge(
                session_id, pssh, "STREAMING", privacy_mode=True
            )

            if ctx.dry_run:
                # Zero egress: the device already proved it can sign. No
                # request leaves the process; no keys are fabricated.
                return SignedMessage(
                    payload=real_challenge,
                    keys=(),
                    label="live-cdm",
                )

            if _is_wellformed_signed_request(challenge):
                real_challenge = challenge

            # Both configured styles ship identical bytes with an explicit
            # content type; unknown styles also get the explicit type.
            licence = (ctx.targets or {}).get("licence", {}) or {}
            body_style = licence.get("body_style", "raw") or "raw"
            content_type = CONTENT_TYPE_FOR.get(body_style, "application/octet-stream")

            from widepipe._http import request as _request
            from widepipe.targets import assert_allowed, redirect_allower

            assert_allowed(ctx.licence_url, ctx.targets)
            headers = dict(ctx.session_headers or {})
            headers["Content-Type"] = content_type
            status, _headers, body = _request(
                "POST", ctx.licence_url,
                headers=headers,
                body=real_challenge,
                timeout=10.0,
                is_allowed=redirect_allower(ctx.targets),
            )
            if status != 200:
                raise RuntimeError(
                    f"licence endpoint returned {status} for the device's "
                    "challenge (refused). The refusal is the server's verdict; "
                    "do not retry or treat any keys as present. A 403 can also "
                    "be a Cloudflare UA/session binding: a cf_clearance "
                    "captured under a different User-Agent answers 403 even "
                    "with a valid challenge."
                )

            try:
                cdm.parse_license(session_id, body)
                keys = [
                    (k.kid.hex, k.key.hex())
                    for k in cdm.get_keys(session_id, type_="CONTENT")
                ]
            except Exception as error:
                raise RuntimeError(f"licence parse failed: {error}") from error

            if not keys:
                raise RuntimeError("licence exchange produced no CONTENT keys")
            requested = kid.hex.upper()
            if not any(k_kid.upper() == requested for k_kid, _ in keys):
                raise RuntimeError(
                    f"requested KID {kid} not present in licence "
                    "(refused or wrong key id)"
                )

            return SignedMessage(
                payload=real_challenge,
                keys=tuple(keys),
                label="live-cdm",
            )
        finally:
            cdm.close(session_id)


def _pssh_for(kid: UUID):
    from pywidevine.pssh import PSSH

    return PSSH.new(WIDEVINE_SYSTEM_ID, [kid])


PROVIDER = LiveCdmProvider()
LICENCE_CLIENT = LiveLicenceClient()
