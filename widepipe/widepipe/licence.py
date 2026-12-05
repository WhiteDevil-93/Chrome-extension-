"""Mock licence client implementing the LicenceClient Protocol.

Kept from the original harness so the --dry-run / mock path still works with
zero plugins. It exercises protocol discipline only: session headers, nonce,
destination allowlist, and denial handling. No Widevine cryptography, no CDM
device parsing, no challenge signing, no content-key unwrapping.

Canned keys are synthetic fixtures used solely for key-handoff accounting.
"""

from __future__ import annotations

import json
import secrets
from dataclasses import dataclass
from uuid import UUID

from ._http import request
from .classify import classify_http
from .seams import AcquireContext, SignedMessage
from .session import ValidatedSession
from .targets import assert_allowed, redirect_allower

# M-82: named as what it is. This is a fixture constant for the mock signed
# message below, not key material; the old name read like a leaked key.
FIXTURE_CANNED_KEY = "00112233445566778899aabbccddeeff"


class LicenceError(RuntimeError):
    pass


@dataclass(frozen=True)
class LicenceReply:
    status: int
    opaque_key_id: str


class MockLicenceClient:
    """Satisfies LicenceClient.acquire() and keeps the legacy request()."""

    def __init__(self, validated: ValidatedSession | None = None,
                 targets: dict | None = None):
        self.validated = validated
        self.targets = targets
        self._nonces: set[str] = set()
        self.acquired: list[AcquireContext] = []

    def acquire(self, challenge: bytes, kid: UUID,
                ctx: AcquireContext) -> SignedMessage:
        """Protocol method. Returns a canned SignedMessage; never leaves the
        allowlisted mock origin in dry-run mode."""
        assert_allowed(ctx.licence_url, ctx.targets or self.targets)
        self.acquired.append(ctx)
        if not challenge:
            raise LicenceError("empty challenge")
        return SignedMessage(
            payload=b"synthetic-signed-message",
            keys=((kid.hex, FIXTURE_CANNED_KEY),),
            label="mock-signed-message",
        )

    def request(self, endpoint: str, challenge: bytes) -> LicenceReply:
        """Legacy mock-server round trip (replay-detection harness)."""
        if self.validated is None:
            raise LicenceError("MockLicenceClient needs a ValidatedSession for request()")
        origin = assert_allowed(endpoint, self.targets)
        url = endpoint if endpoint.startswith(origin) else f"{origin}{endpoint.split(origin, 1)[-1]}"
        nonce = secrets.token_urlsafe(16)
        if nonce in self._nonces:
            raise LicenceError("nonce reuse refused")
        self._nonces.add(nonce)
        body = json.dumps({
            "nonce": nonce, "challenge": challenge.hex(),
            "session": "operator-owned",
        }).encode()
        headers = dict(self.validated.session.headers())
        headers["Content-Type"] = "application/json"
        headers["X-Widepipe-Nonce"] = nonce
        status, _, payload = request("POST", url, headers=headers, body=body,
                                       is_allowed=redirect_allower(self.targets))
        if status != 200:
            raise LicenceError(f"licence refused: {classify_http(status).kind} ({status})")
        try:
            reply = json.loads(payload or b"{}")
        except json.JSONDecodeError as error:
            raise LicenceError("licence reply was not JSON") from error
        if not reply.get("keyId"):
            raise LicenceError("licence reply carried no key id — aborting")
        return LicenceReply(status=status, opaque_key_id=str(reply["keyId"]))
