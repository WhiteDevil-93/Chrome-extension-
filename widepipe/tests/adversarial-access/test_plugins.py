"""Plugin discovery is real, not decorative: Protocols, entry points, TOML
paths, CLI overrides, fail-closed behaviour, and conformance checking.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from stub_plugins import StubCdmProvider, StubLicenceClient

from widepipe import (
    AcquireContext,
    CdmProvider,
    Device,
    LicenceClient,
    NoDeviceConfigured,
    NoLicenceClientConfigured,
    PluginError,
    SignedMessage,
    discover,
    resolve,
)

HERE = Path(__file__).resolve().parent


class FakeEntryPoint:
    def __init__(self, name, obj):
        self.name, self._obj = name, obj

    def load(self):
        return self._obj


def test_protocols_are_runtime_checkable_and_stubs_conform():
    assert isinstance(StubCdmProvider(), CdmProvider)
    assert isinstance(StubLicenceClient(), LicenceClient)
    assert isinstance(StubCdmProvider().provide(), Device)


def test_nothing_registered_fails_closed_at_both_seams():
    cfg = {"plugins": {}}
    with pytest.raises(NoDeviceConfigured, match="no CdmProvider registered"):
        resolve("provider", cfg, entry_points=[])
    with pytest.raises(NoLicenceClientConfigured, match="no LicenceClient registered"):
        resolve("licence_client", cfg, entry_points=[])


def test_none_override_explicitly_disables_a_seam():
    cfg = {"plugins": {}}
    with pytest.raises(NoDeviceConfigured):
        resolve("provider", cfg, "none", entry_points=[])


def test_entry_point_discovery_instantiates_a_class():
    cfg = {"plugins": {}}
    eps = [FakeEntryPoint("stub", StubCdmProvider)]
    obj = discover("provider", cfg, entry_points=eps)
    assert isinstance(obj, CdmProvider)
    assert obj.provide().label == "stub-provider"


def test_entry_point_discovery_accepts_an_instance():
    eps = [FakeEntryPoint("stub", StubLicenceClient())]
    obj = discover("licence_client", {"plugins": {}}, entry_points=eps)
    assert isinstance(obj, LicenceClient)


def test_a_non_conforming_plugin_is_rejected():
    class Wrong:
        pass

    eps = [FakeEntryPoint("bad", Wrong())]
    with pytest.raises(PluginError, match="does not satisfy"):
        discover("provider", {"plugins": {}}, entry_points=eps)


def test_toml_declared_local_path_loads_without_a_core_commit(tmp_path):
    plugin = tmp_path / "provider.py"
    plugin.write_text(
        "from widepipe.seams import Device\n"
        "class Local:\n"
        "    def provide(self): return Device(handle='local', label='local-provider')\n"
        "PROVIDER = Local()\n",
        encoding="utf-8",
    )
    cfg = {"plugins": {"provider_path": "provider.py"}}
    obj = discover("provider", cfg, targets_path=tmp_path / "targets.toml",
                   entry_points=[])
    assert isinstance(obj, CdmProvider)
    assert obj.provide().label == "local-provider"


def test_local_path_cannot_escape_the_config_root(tmp_path):
    cfg = {"plugins": {"provider_path": "../../outside.py"}}
    with pytest.raises(PluginError, match="escapes the config root"):
        discover("provider", cfg, targets_path=tmp_path / "targets.toml",
                 entry_points=[])


def test_absolute_local_path_is_refused(tmp_path):
    cfg = {"plugins": {"provider_path": str(HERE / "stub_plugins.py")}}
    with pytest.raises(PluginError, match="must be relative"):
        discover("provider", cfg, targets_path=tmp_path / "targets.toml",
                 entry_points=[])


def test_cli_override_module_attribute_wins_over_entry_points():
    override = "stub_plugins:StubCdmProvider"
    obj = discover("provider", {"plugins": {}}, override,
                   entry_points=[FakeEntryPoint("other", StubLicenceClient())])
    assert isinstance(obj, CdmProvider)


def test_bad_reference_is_a_plugin_error_not_an_import_crash():
    with pytest.raises(PluginError, match="module:attribute"):
        discover("provider", {"plugins": {}}, "no-colon-here", entry_points=[])


def test_stub_licence_client_returns_canned_signed_messages():
    from uuid import UUID
    client = StubLicenceClient()
    ctx = AcquireContext(manifest_url="http://127.0.0.1:1/m.mpd",
                         licence_url="http://127.0.0.1:1/licence",
                         kid=UUID(int=1), targets={})
    signed = client.acquire(b"challenge", UUID(int=1), ctx)
    assert isinstance(signed, SignedMessage)
    assert len(signed.keys) == 2
    assert client.calls[0]["dryRun"] is True
