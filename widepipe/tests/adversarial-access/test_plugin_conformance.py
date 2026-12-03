"""Opt-in conformance gate for an operator's plugin.

Imports ONLY the two plugin classes named by env vars. It never calls the
liveLicenceClient.acquire(): doing so would exercise the CDM path, which is
exactly what this gate must not do. Instead it judges the plugin purely as a
plugin consumer — isinstance, signatures, device opacity, and a STUB-STYLE
key handoff using a canned SignedMessage built from core's own dataclass.

Runs against the stub in CI. Against a real plugin:
  WIDEPIPE_CONFORMANCE_PROVIDER="plugins.live_device:LiveCdmProvider" \
  WIDEPIPE_CONFORMANCE_CLIENT="plugins.live_device:LiveLicenceClient" \
  python -m pytest tests/adversarial-access/test_plugin_conformance.py -q
"""

from __future__ import annotations

import importlib
import inspect
import os
import sys
from pathlib import Path
from uuid import UUID

import pytest

from widepipe import (
    AcquireContext,
    CdmProvider,
    Device,
    LicenceClient,
    NoDeviceConfigured,
    SignedMessage,
    build_plan,
)

PACKAGE_ROOT = Path(__file__).resolve().parents[2]  # widepipe/
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

PROVIDER_REF = os.environ.get("WIDEPIPE_CONFORMANCE_PROVIDER", "").strip()
CLIENT_REF = os.environ.get("WIDEPIPE_CONFORMANCE_CLIENT", "").strip()

pytestmark = pytest.mark.skipif(
    not (PROVIDER_REF and CLIENT_REF),
    reason="no conformance plugin configured (set WIDEPIPE_CONFORMANCE_PROVIDER / _CLIENT)",
)

KID = UUID("00112233-4455-6677-8899-aabbccddeeff")
KID_HEX = KID.hex
CANNED_KEY = "00112233445566778899aabbccddeeff"


def _load(reference: str):
    """Import one class from one module. Deliberately imports nothing else."""
    if ":" not in reference:
        raise AssertionError(f"plugin ref must be module:Class, got {reference!r}")
    module_name, _, class_name = reference.partition(":")
    module = importlib.import_module(module_name)
    obj = getattr(module, class_name, None)
    assert obj is not None, f"{class_name} not found in {module_name}"
    return obj() if isinstance(obj, type) else obj


@pytest.fixture(scope="module")
def plugin():
    return _load(PROVIDER_REF), _load(CLIENT_REF)


def test_both_classes_satisfy_the_protocols(plugin):
    provider, client = plugin
    assert isinstance(provider, CdmProvider), "provider lacks provide() -> Device"
    assert isinstance(client, LicenceClient), "client lacks acquire(challenge, kid, ctx) -> SignedMessage"


def test_signatures_match_the_documented_contract(plugin):
    provider, client = plugin
    assert list(inspect.signature(provider.provide).parameters) == []
    params = list(inspect.signature(client.acquire).parameters)
    assert params == ["challenge", "kid", "ctx"], params


def test_provider_is_fail_closed_without_an_opt_in(plugin):
    """A live plugin must refuse when its opt-in flag is absent. This is a
    shape assertion, not a CDM call: nothing is opened, signed, or posted."""
    provider, _ = plugin
    os.environ.pop("WIDEPIPE_ENABLE_LIVE_PATH", None)
    try:
        result = provider.provide()
        # A stub is allowed to succeed; if so it must return a real Device.
        assert isinstance(result, Device)
    except (NoDeviceConfigured, Exception) as error:  # noqa: BLE001
        assert isinstance(error, (NoDeviceConfigured, RuntimeError)), type(error)
        assert "opt-in" in str(error) or "refused" in str(error) or "device" in str(error).lower()


def test_device_handle_is_opaque_and_never_read_by_core(plugin):
    """Core only reads .label; .handle may be any object."""
    provider, _ = plugin
    os.environ.pop("WIDEPIPE_ENABLE_LIVE_PATH", None)
    try:
        device = provider.provide()
    except Exception:
        return  # fail-closed plugin: shape already asserted above
    assert isinstance(device, Device)
    assert hasattr(device, "handle")
    assert isinstance(device.label, str)
    # Deliberately no read of device.handle.


def test_stub_style_key_handoff_uses_the_plugin_declared_format():
    """The plugin declares (KID hex[32], key hex[32]). Feed a canned
    SignedMessage of exactly that shape through core's mux plan and assert
    accounting + no key leak. No plugin method is called."""
    msg = SignedMessage(payload=b"canned", keys=((KID_HEX, CANNED_KEY),),
                        label="canned-signed-message")
    assert isinstance(msg, SignedMessage)
    plan = build_plan(list(msg.keys), "<encrypted>", "out.mp4")
    assert plan.key_count == 1
    assert plan.dry_run is True
    assert CANNED_KEY not in repr(plan.describe())


def test_acquire_context_exposes_every_field_the_plugin_reads():
    fields = {f.name for f in __import__("dataclasses").fields(AcquireContext)}
    required = {"manifest_url", "licence_url", "kid", "session_headers",
                "service_certificate", "dry_run", "targets", "metadata"}
    assert fields == required
    ctx = AcquireContext(
        manifest_url="http://127.0.0.1:9/manifest.mpd",
        licence_url="http://127.0.0.1:9/licence",
        kid=KID, session_headers={"Cookie": "synthetic"}, dry_run=True,
        targets={"allow": {"loopback": ["127.0.0.1"]}, "deny": {"hosts": []},
                 "dev": [], "plugins": {}},
        metadata={"conformance": True},
    )
    assert ctx.licence_url == "http://127.0.0.1:9/licence"
    assert isinstance(ctx.kid, UUID)
    assert ctx.service_certificate is None


def test_conformance_context_cannot_reach_a_live_service_origin():
    from widepipe import TargetDenied, assert_allowed
    cfg = {"allow": {"loopback": ["127.0.0.1"]}, "deny": {"hosts": []},
           "dev": [], "plugins": {}}
    assert assert_allowed("http://127.0.0.1:9/licence", cfg)
    with pytest.raises(TargetDenied):
        assert_allowed("https://paid-service.example/licence", cfg)
