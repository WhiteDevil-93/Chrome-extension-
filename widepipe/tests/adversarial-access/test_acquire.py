"""End-to-end acquire scaffolding: seam stop, plugin path, key handoff,
dry-run accounting, licence templating, and the no-leak guarantees.
"""

from __future__ import annotations

import base64
import struct
from uuid import UUID

import pytest

from conftest import VALID_COOKIE
from stub_plugins import StubCdmProvider, StubLicenceClient, STUB_KEY
from widepipe import Session, acquire
from widepipe.pssh import WIDEVINE_SYSTEM_ID
from widepipe.seams import NoDeviceConfigured, NoLicenceClientConfigured, AcquireContext
from widepipe.urls import render_licence_url
from widepipe.urls import UrlError
from widepipe.targets import TargetDenied

KID = UUID("00112233-4455-6677-8899-aabbccddeeff")


def _pssh_box(kid: UUID) -> bytes:
    body = bytes([1]) + b"\0\0\0" + WIDEVINE_SYSTEM_ID.bytes
    body += struct.pack(">I", 1) + kid.bytes + struct.pack(">I", 0)
    encoded = base64.b64encode(body).decode()
    return f"""<?xml version="1.0"?>
<MPD xmlns:cenc="urn:mpeg:cenc:2013" type="static">
  <Period><AdaptationSet>
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
      <cenc:pssh>{encoded}</cenc:pssh>
      <Laurl>/licence</Laurl>
    </ContentProtection>
    <Representation id="r0"><BaseURL>/segment/0.m4s</BaseURL></Representation>
  </AdaptationSet></Period>
</MPD>""".encode()


@pytest.fixture
def cfg(targets):
    targets["plugins"] = {
        "provider_path": "tests/adversarial-access/stub_plugins.py",
        "licence_client_path": "tests/adversarial-access/stub_plugins.py",
        "provider_entry_point": "",
        "licence_client_entry_point": "",
    }
    targets["licence"] = {"url_template": "", "service_certificate_url": ""}
    return targets


@pytest.fixture
def manifest_server(state, targets):
    """Loopback server serving a manifest with a real PSSH/KID."""
    from conftest import start_server
    import conftest
    original = conftest.MPD
    conftest.MPD = _pssh_box(KID).decode()
    # The handler reads conftest.MPD at request time via module global.
    server = start_server(state)
    url = f"http://127.0.0.1:{server.server_address[1]}/manifest.mpd"
    yield url
    server.shutdown()
    server.server_close()
    conftest.MPD = original


def _session(origin):
    return Session(origin=origin, cookie_header=VALID_COOKIE, entitled=True)


def test_no_provider_registered_raises_at_the_seam(manifest_server, targets, tmp_path):
    with pytest.raises(NoDeviceConfigured):
        # resolve() is the seam; acquire() surfaces it rather than swallowing.
        from widepipe import resolve
        resolve("provider", targets, entry_points=[])


def test_acquire_is_dry_run_by_default_and_raises_without_plugins(manifest_server, targets, tmp_path):
    with pytest.raises(NoDeviceConfigured, match="no CdmProvider registered"):
        acquire(manifest_url=manifest_server, session=_session(manifest_server),
                targets=targets, output_path=tmp_path / "out.mp4",
                provider_override="none", client_override="none")


def test_stub_plugins_complete_the_path_and_hand_keys_to_the_mux_plan(
        manifest_server, cfg, tmp_path):
    from widepipe import acquire as do_acquire
    result = do_acquire(
        manifest_url=manifest_server, session=_session(manifest_server),
        targets=cfg, output_path=tmp_path / "out.mp4",
    )
    assert result.ok is True, result.reason
    assert "target-allowlisted" in result.stages
    assert "session-validated" in result.stages
    assert "kids-extracted:1" in result.stages
    assert "device-provided" in result.stages
    assert "licence-acquired" in result.stages
    assert "mux-plan-built" in result.stages
    assert result.dry_run is True
    assert result.kids == [str(KID)]
    assert result.key_count == 2  # stub returns two canned keys per KID
    assert result.plan["keyCount"] == 2
    assert result.plan["dryRun"] is True


def test_key_hex_never_appears_in_the_result_or_its_log(
        manifest_server, cfg, tmp_path):
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    log = repr(result.as_log())
    assert STUB_KEY not in log
    assert "ffeeddcc" not in log
    assert VALID_COOKIE not in log


def test_licence_url_templating_renders_and_stays_allowlisted(targets):
    url = render_licence_url("http://127.0.0.1:9/licence?kid={kid_hex}",
                             kid=KID, manifest_url="http://127.0.0.1:9/manifest.mpd",
                             targets=targets)
    assert KID.hex in url


def test_licence_template_rejects_expression_fields(targets):
    with pytest.raises(UrlError, match="unsupported licence URL fields"):
        render_licence_url("http://127.0.0.1:9/{kid.__class__}", kid=KID,
                           manifest_url="http://127.0.0.1:9/m.mpd", targets=targets)


def test_licence_template_cannot_render_a_foreign_origin(targets):
    with pytest.raises(TargetDenied):
        render_licence_url("https://paid-service.example/licence?kid={kid}",
                           kid=KID, manifest_url="http://127.0.0.1:9/m.mpd",
                           targets=targets)


def test_templated_licence_url_reaches_the_plugin_context(manifest_server, cfg, tmp_path):
    cfg["licence"]["url_template"] = "http://127.0.0.1:9/licence?kid={kid_hex}"
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4",
                     provider_override="stub_plugins:StubCdmProvider",
                     client_override="stub_plugins:StubLicenceClient")
    assert result.ok is True, result.reason
    assert result.plan["keyCount"] == 2


def test_service_certificate_url_is_fetched_and_passed_through(
        manifest_server, cfg, tmp_path, monkeypatch):
    cfg["licence"]["service_certificate_url"] = f"{manifest_server.rsplit('/', 1)[0]}/manifest.mpd"
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    assert result.ok is True, result.reason
    assert "service-certificate-fetched" in result.stages


def test_a_dynamic_manifest_aborts_before_the_device_seam(
        manifest_server, cfg, tmp_path, monkeypatch):
    import importlib
    mod = importlib.import_module("widepipe.acquire")
    original = mod.request

    def dynamic(method, url, headers=None, **kwargs):
        if url.endswith("/manifest.mpd"):
            return 200, {"Content-Type": "application/dash+xml"}, \
                b'<MPD type="dynamic"><Period/></MPD>'
        return original(method, url, headers=headers, **kwargs)

    monkeypatch.setattr(mod, "request", dynamic)
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    assert result.ok is False
    assert "unbounded stream" in result.reason
    assert "device-provided" not in result.stages


def test_a_foreign_manifest_url_never_reaches_the_seam(targets, tmp_path):
    result = acquire(manifest_url="https://paid-service.example/manifest.mpd",
                     session=Session(origin="https://paid-service.example",
                                     cookie_header=VALID_COOKIE, entitled=True),
                     targets=targets, output_path=tmp_path / "out.mp4")
    assert result.ok is False
    assert "not in allowlist" in result.reason
    assert result.stages == []
