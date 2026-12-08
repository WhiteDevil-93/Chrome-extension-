"""A licence client that returns no keys, for the execute-needs-keys refusal."""

from __future__ import annotations

from widepipe.seams import SignedMessage


class EmptyLicenceClient:
    def acquire(self, challenge: bytes, kid, ctx) -> SignedMessage:
        return SignedMessage(payload=b"empty", keys=(), label="empty")


LICENCE_CLIENT = EmptyLicenceClient()
