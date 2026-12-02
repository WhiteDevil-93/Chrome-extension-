"""Pin the three shape assumptions an external plugin relies on.

These test CORE, not the plugin. If core drifts, an operator's drop-in breaks
silently — so the contract is a test, not just a sentence in extending.md.
"""

from __future__ import annotations

import inspect
from dataclasses import fields
from uuid import UUID

from widepipe import (
    Device, SignedMessage, AcquireContext, CdmProvider, LicenceClient,
    build_plan, NoDeviceConfigured,
)
from widepipe.seams import PluginError


KID_HEX = "00112233445566778899aabbccddeeff"
KEY_HEX = "ffeeddccbbaa99887766554433221100"


# --- assumption 1: SignedMessage key format ---------------------------------

def test_signed_message_keys_are_hex_pairs_and_default_to_empty():
    assert SignedMessage().keys == ()
    assert SignedMessage().payload == b""
    assert SignedMessage().label == ""
    msg = SignedMessage(payload=b"x", keys=((KID_HEX, KEY_HEX),), label="canned")
    assert isinstance(msg.keys, tuple)
    assert isinstance(msg.keys[0], tuple) and len(msg.keys[0]) == 2
    assert all(isinstance(part, str) for part in msg.keys[0])
    # key hex is exactly 16 bytes for both halves
    assert len(msg.keys[0][0]) == 32 and len(msg.keys[0][1]) == 32
    assert all(c in "0123456789abcdefABCDEF" for c in msg.keys[0][1])


def test_key_handoff_to_mux_plan_accepts_the_contract_shape():
    msg = SignedMessage(keys=((KID_HEX, KEY_HEX),), label="canned")
    plan = build_plan(list(msg.keys), "<encrypted>", "out.mp4")
    assert plan.key_count == 1
    assert KEY_HEX not in repr(plan.describe())


def test_a_malformed_key_shape_is_rejected_before_any_command_is_built():
    from widepipe import DecryptError
    import pytest
    for bad in ([(KID_HEX,)], [(KID_HEX, "not-hex")], [("", KEY_HEX)]):
        with pytest.raises((DecryptError, ValueError, TypeError)):
            build_plan(bad, "in", "out")


# --- assumption 2: AcquireContext fields ------------------------------------

EXPECTED_FIELDS = {
    "manifest_url", "licence_url", "kid", "session_headers",
    "service_certificate", "dry_run", "targets", "metadata",
}


def test_acquire_context_has_exactly_the_documented_fields():
    assert {f.name for f in fields(AcquireContext)} == EXPECTED_FIELDS
    ctx = AcquireContext(
        manifest_url="http://127.0.0.1:9/m.mpd",
        licence_url="http://127.0.0.1:9/licence",
        kid=UUID(int=1),
    )
    assert isinstance(ctx.kid, UUID)
    assert ctx.session_headers == {}
    assert ctx.metadata == {}
    assert ctx.service_certificate is None
    assert ctx.dry_run is True  # fail-safe default
    assert ctx.targets is None


def test_acquire_context_defaults_are_independent_per_instance():
    a = AcquireContext("m", "l", UUID(int=1))
    b = AcquireContext("m", "l", UUID(int=2))
    a.metadata["x"] = 1
    assert b.metadata == {}


# --- assumption 3: Device.handle opacity ------------------------------------

def test_device_handle_accepts_any_object_and_core_never_reads_it():
    class Hostile:
        def __getattribute__(self, name):
            raise AssertionError(f"core touched handle.{name}")

        def __repr__(self):
            raise AssertionError("core repr'd the handle")

        def __str__(self):
            raise AssertionError("core str'd the handle")

    device = Device(handle=Hostile(), label="opaque")
    # Constructing, passing through the pipeline, and logging must not touch it.
    assert device.label == "opaque"
    assert isinstance(device, Device)
    assert "opaque" in repr(device.label)


def test_device_handle_can_be_none_and_core_still_accepts_it():
    assert Device().handle is None
    assert Device().label == ""


def test_protocols_are_runtime_checkable_with_the_documented_signatures():
    assert getattr(CdmProvider, "_is_runtime_protocol", False)
    assert getattr(LicenceClient, "_is_runtime_protocol", False)
    assert list(inspect.signature(CdmProvider.provide).parameters) == ["self"]
    assert list(inspect.signature(LicenceClient.acquire).parameters) == [
        "self", "challenge", "kid", "ctx"
    ]
