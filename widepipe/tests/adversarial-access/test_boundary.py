"""The boundary is a test, not a paragraph. Core must stay free of device
material, CDM libraries, key unwrapping, and live-service licence logic.

Loopback-green certifies modeled surfaces only; unmodeled surfaces
(redirects, redirects' headers, content negotiation) require explicit
harness coverage - a green loopback run that never redirects says nothing
about redirect behaviour.
"""

from __future__ import annotations

import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
CORE = ROOT / "widepipe"


def test_header_clause_is_present_and_unambiguous():
    text = (CORE / "__init__.py").read_text(encoding="utf-8")
    assert "NON-REDISTRIBUTION" in text
    assert "does NOT" in text
    assert "operators supply plugins under their own warrant" in text


def test_notice_states_the_split():
    import widepipe
    assert "operators supply plugins" in widepipe.NOTICE.lower()
    assert "no device material" in widepipe.NOTICE.lower()


def test_docs_extending_exists_and_states_the_boundary_in_one_place():
    text = (ROOT / "docs" / "extending.md").read_text(encoding="utf-8")
    assert "Core does not ship device material or a live licence implementation" in text
    assert "under their own warrant" in text
    assert "NoDeviceConfigured" in text
    assert "widepipe.cdm_provider" in text
    assert "widepipe.licence_client" in text


def test_core_never_imports_a_cdm_library_or_reads_a_browser_profile():
    forbidden = (
        "import pywidevine", "from pywidevine", "widevinecdm",
        "appdata", "localappdata", "device.wvd", "sqlite3.connect",
        "load_extension", "Cdm(", "get_license_challenge(",
    )
    for path in CORE.glob("*.py"):
        text = path.read_text(encoding="utf-8").lower()
        for token in forbidden:
            assert token.lower() not in text, f"{path.name} contains {token}"


def test_core_never_generates_or_provisions_device_material():
    forbidden = ("create_device(", "rsa.generate_private_key", "keybox",
                 "oem_provisioning", "get_license_challenge(", "parse_license(")
    for path in CORE.glob("*.py"):
        text = path.read_text(encoding="utf-8").lower()
        for token in forbidden:
            assert token not in text, f"{path.name} contains {token}"


def test_pyproject_declares_both_entry_point_groups_and_no_implementations():
    with open(ROOT / "pyproject.toml", "rb") as handle:
        cfg = tomllib.load(handle)
    groups = cfg["project"]["entry-points"]
    assert "widepipe.cdm_provider" in groups
    assert "widepipe.licence_client" in groups
    assert "widepipe.executor" in groups
    assert groups["widepipe.cdm_provider"] == {}
    assert groups["widepipe.licence_client"] == {}
    assert groups["widepipe.executor"] == {}


def test_targets_toml_registers_no_live_origin_and_plugins_stay_fail_closed():
    """An operator MAY register a plugin (that is the point of the seams), but
    no live third-party origin is ever allowlisted, and any registered plugin
    must refuse without its explicit opt-in flag."""
    with open(ROOT / "targets.toml", "rb") as handle:
        cfg = tomllib.load(handle)
    assert cfg["deny"]["hosts"] == []
    assert cfg["dev"] if "dev" in cfg else True
    assert cfg["licence"]["url_template"] == ""
    text = (ROOT / "targets.toml").read_text(encoding="utf-8").lower()
    assert "onlyfans" not in text
    # Only loopback is allowed by default: a live service origin cannot be
    # reached through the allowlist at all.
    assert cfg["allow"]["loopback"] == ["127.0.0.1", "localhost", "::1"]

    plugins = cfg["plugins"]
    for key, value in plugins.items():
        if key.endswith("_path") and value:
            path = (ROOT / value).resolve()
            assert path.is_relative_to(ROOT.resolve()), f"{value} escapes the config root"
            assert path.is_file(), f"registered plugin missing: {value}"


def test_registered_plugin_refuses_without_the_opt_in():
    """Operator-supplied plugin is present but inert. Import only the two
    classes; assert provide() refuses when WIDEPIPE_ENABLE_LIVE_PATH is unset."""
    import os
    import sys
    os.environ.pop("WIDEPIPE_ENABLE_LIVE_PATH", None)
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    try:
        module = __import__("plugins.live_device", fromlist=["PROVIDER", "LICENCE_CLIENT"])
    except ImportError:
        pytest.skip("no operator plugin installed")
    from widepipe import CdmProvider, LicenceClient
    assert isinstance(module.PROVIDER, CdmProvider)
    assert isinstance(module.LICENCE_CLIENT, LicenceClient)
    with pytest.raises(Exception) as raised:
        module.PROVIDER.provide()
    assert "refused" in str(raised.value) or "opt-in" in str(raised.value)


def test_cli_acquire_rejects_a_foreign_origin_before_any_seam():
    import contextlib
    import json
    from io import StringIO

    from widepipe.__main__ import main

    out = StringIO()
    with contextlib.redirect_stdout(out):
        code = main([
            "acquire", "https://paid-service.example/manifest.mpd",
            "--provider", "none", "--licence-client", "none",
        ])
    assert code != 0
    payload = json.loads(out.getvalue())
    assert payload["ok"] is False
    assert "not in allowlist" in payload["reason"]


def test_cli_acquire_surfaces_NoDeviceConfigured_at_the_seam(tmp_path, state):
    """A loopback mock gets past the allowlist and session gate, so the CLI
    reaches the provider seam and must report it as a distinct error."""
    import contextlib
    import json
    from io import StringIO

    from test_acquire import KID, _pssh_box
    from widepipe.__main__ import main

    import conftest
    from conftest import VALID_COOKIE, start_server

    original_mpd = conftest.MPD
    conftest.MPD = _pssh_box(KID).decode()
    cookie_file = tmp_path / "cookie.txt"
    cookie_file.write_text(VALID_COOKIE, encoding="utf-8")
    server = start_server(state)
    url = f"http://127.0.0.1:{server.server_address[1]}/manifest.mpd"
    try:
        out = StringIO()
        with contextlib.redirect_stdout(out):
            code = main([
                "acquire", url, "--cookie-file", str(cookie_file),
                "--provider", "none", "--licence-client", "none",
                "--targets", str(ROOT / "targets.toml"),
            ])
        assert code == 3
        # The hub and the native host parse the LAST stdout line; a pretty-printed
        # payload here would reach them as "unparseable" and lose the seam's name.
        lines = out.getvalue().strip().splitlines()
        assert len(lines) == 1, f"seam payload must be one line: {lines!r}"
        payload = json.loads(lines[0])
        assert payload["ok"] is False
        assert payload["seam"] == "NoDeviceConfigured"
    finally:
        server.shutdown()
        server.server_close()
        conftest.MPD = original_mpd
