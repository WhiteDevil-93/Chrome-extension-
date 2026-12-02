"""Header notice, package installability, and non-redistribution clause."""

from __future__ import annotations

import importlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_non_redistribution_and_no_live_path_are_stated_in_the_package_header():
    text = (ROOT / "widepipe" / "__init__.py").read_text(encoding="utf-8")
    assert "NON-REDISTRIBUTION" in text
    assert "Personal" in text and "offline" in text
    assert "does NOT extract Widevine/CDM device credentials" in text
    assert "does NOT" in text  # no ambiguous 'may/might' framing


def test_notice_is_exported():
    import widepipe
    assert "no redistribution" in widepipe.NOTICE.lower()
    assert "live-service" in widepipe.NOTICE.lower()


def test_targets_toml_has_no_live_service_origin():
    text = (ROOT / "targets.toml").read_text(encoding="utf-8")
    assert "127.0.0.1" in text
    assert "WIDEPIPE_ALLOW_DEV_TARGETS" in text
    assert "onlyfans" not in text.lower()


def test_pyproject_is_installable_shape():
    import tomllib
    with open(ROOT / "pyproject.toml", "rb") as handle:
        cfg = tomllib.load(handle)
    assert cfg["build-system"]["build-backend"] == "setuptools.build_meta"
    assert cfg["project"]["name"] == "widepipe"
    assert cfg["project"]["requires-python"] == ">=3.11"
    assert cfg["tool"]["pytest"]["ini_options"]["testpaths"] == ["tests/adversarial-access"]


def test_no_module_reads_a_browser_profile_or_cdm_path():
    source = ROOT / "widepipe"
    forbidden = ("widevinecdm", "device.wvd", "appdata", "localappdata",
                 "load_extension", "sqlite3.connect")
    for path in source.glob("*.py"):
        text = path.read_text(encoding="utf-8").lower()
        for token in forbidden:
            assert token not in text, f"{path.name} contains {token}"
