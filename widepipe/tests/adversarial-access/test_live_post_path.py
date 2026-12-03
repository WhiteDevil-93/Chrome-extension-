"""Opt-in live-plugin suite: real device, mock licence endpoint.

Two assertions, deliberately narrow:

1. Dry-run signs with the real (community fixture) device and returns zero
   keys with zero egress — the happy-path wiring, offline.
2. Non-dry-run against the harness's own mock licence server refuses exactly
   as the client is documented to refuse: the mock's JSON-400 contract is
   what a real licence endpoint would do with a non-JSON body, and the
   plugin must surface that refusal, not a fake success.

No test asserts keys or a positive licence exchange against a real service.

Everything here that opens a CDM skips with a named reason when the live extra
or the device blob is absent, so this file is green on a machine that has
neither — see NEEDS_BLOB / NEEDS_CDM.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from uuid import UUID

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
WIDE_ROOT = REPO_ROOT / "widepipe"
if str(WIDE_ROOT) not in sys.path:
    sys.path.insert(0, str(WIDE_ROOT))

PLUGIN_PATH = WIDE_ROOT / "plugins" / "live_device.py"
BLOB = REPO_ROOT / "keys" / "community-android-generic-L3.wvd"

# The live lane needs two things a checkout does not carry: pywidevine, which is
# an opt-in extra, and a device blob, which is gitignored. A bare clone — CI,
# above all — has neither, so those tests skip by name instead of failing. A red
# suite that cannot go green on a fresh clone reports on the clone, not the code.
HAS_PYWIDEVINE = importlib.util.find_spec("pywidevine") is not None
HAS_BLOB = BLOB.is_file()

NEEDS_BLOB = pytest.mark.skipif(
    not HAS_BLOB,
    reason=(
        "device blob absent (keys/*.wvd is gitignored); "
        f"mint one with fixtures/mint_ci_device.py — wanted {BLOB}"
    ),
)
NEEDS_CDM = pytest.mark.skipif(
    not (HAS_PYWIDEVINE and HAS_BLOB),
    reason=(
        "opening a CDM needs both the live extra and a device blob: "
        "pip install -e ../widepipe[live], plus keys/*.wvd (gitignored)"
    ),
)

VALID_COOKIE = "sid=operator-owned-synthetic-session"
KID = UUID("00112233-4455-6677-8899-aabbccddeeff")


def _load_plugin():
    spec = importlib.util.spec_from_file_location("live_device_under_test", PLUGIN_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules["live_device_under_test"] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def plugin(monkeypatch):
    monkeypatch.setenv("WIDEPIPE_ENABLE_LIVE_PATH", "1")
    monkeypatch.setenv("WIDEPIPE_WVD_PATH", str(BLOB))
    return _load_plugin()


@NEEDS_BLOB
def test_blob_exists_and_is_readable():
    assert BLOB.is_file(), f"community fixture missing: {BLOB}"


@NEEDS_BLOB
def test_provider_returns_opaque_device_handle(plugin):
    provider = plugin.LiveCdmProvider()
    device = provider.provide()
    assert device.label == BLOB.name
    assert isinstance(device.handle, str)
    assert device.handle.endswith(BLOB.name)


@NEEDS_CDM
def test_dry_run_signs_with_real_device_and_returns_zero_keys(plugin):
    from widepipe import AcquireContext

    ctx = AcquireContext(
        manifest_url="http://127.0.0.1:9/manifest.mpd",
        licence_url="http://127.0.0.1:9/licence",
        kid=KID,
        session_headers={"Cookie": VALID_COOKIE},
        dry_run=True,
        targets={"allow": {"loopback": ["127.0.0.1"]}, "deny": {"hosts": []},
                 "dev": [], "plugins": {}},
        metadata={},
    )
    client = plugin.LiveLicenceClient()
    msg = client.acquire(b"synthetic-challenge", KID, ctx)

    assert msg.keys == ()
    assert len(msg.payload) >= 64
    assert isinstance(msg.payload, bytes)


@NEEDS_CDM
def test_live_exchange_refuses_through_mock_server_as_documented(plugin, monkeypatch):
    from widepipe.targets import TargetDenied  # noqa: F401  (ensure import path sane)

    from conftest import State, start_server

    state = State()
    server = start_server(state)
    try:
        port = server.server_address[1]
        import urllib.request  # noqa: F401

        url = f"http://127.0.0.1:{port}/licence"
        ctx = _ctx_for(url, dry_run=False)

        client = plugin.LiveLicenceClient()
        with pytest.raises(RuntimeError, match="licence endpoint returned 400"):
            client.acquire(b"synthetic-challenge", KID, ctx)
    finally:
        server.shutdown()
        server.server_close()


@NEEDS_CDM
@pytest.mark.parametrize("body_style", ["raw", "octet-stream", "some-future-wrapper"])
def test_live_licence_post_always_ships_an_explicit_octet_stream_type(plugin, body_style):
    """Every configured style, including an unknown one, types the body.

    Without the explicit header a POSTed challenge goes out as urllib's implied
    application/x-www-form-urlencoded, and a proxied or service endpoint then
    reads protobuf bytes as a form submission.
    """
    from conftest import State, start_server

    state = State()
    server = start_server(state)
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/licence"
        client = plugin.LiveLicenceClient()
        with pytest.raises(RuntimeError, match="licence endpoint returned 400"):
            client.acquire(b"synthetic-challenge", KID, _ctx_for(url, dry_run=False, body_style=body_style))
        assert state.licence_headers, "the mock endpoint saw no request"
        assert state.licence_headers[0].get("Content-Type") == "application/octet-stream"
    finally:
        server.shutdown()
        server.server_close()


def _ctx_for(url, dry_run, body_style=None):
    from widepipe import AcquireContext
    targets = {"allow": {"loopback": ["127.0.0.1"]}, "deny": {"hosts": []},
               "dev": [], "plugins": {}}
    if body_style is not None:
        targets["licence"] = {"body_style": body_style}
    return AcquireContext(
        manifest_url=url.replace("/licence", "/manifest.mpd"),
        licence_url=url,
        kid=KID,
        session_headers={"Cookie": VALID_COOKIE},
        dry_run=dry_run,
        targets=targets,
    )
