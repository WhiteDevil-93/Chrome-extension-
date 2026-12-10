"""RT-004/RT-005: the hub tightens its own data directories at startup.

The DACL must lose the inherited broad grant, keep the owner, and stay put on a
second run — a boot that rewrites the ACL every launch is churn nobody asked
for. Windows-only: on POSIX the mode is the mechanism and these assertions do
not apply.
"""

import subprocess
import sys

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="ACL assertions are Windows-only")

from hub.__main__ import _acl_is_tight, _tighten_acl, _tighten_data_dirs  # noqa: E402


def dacl(path):
    return subprocess.run(["icacls", str(path)], capture_output=True,
                          text=True, errors="replace", timeout=15).stdout


def grant_like_the_share(path):
    """%TEMP% has no Authenticated Users ACE; the share does. Plant it so the
    test reproduces the condition instead of asserting on the parent's luck.
    The (OI)(CI) flags are silently ignored on a FILE — icacls reports success
    and adds nothing — so they are only passed for a directory."""
    flags = "(OI)(CI)" if path.is_dir() else ""
    subprocess.run(["icacls", str(path), "/grant", f"*S-1-5-11:{flags}M"],
                   capture_output=True, timeout=15, check=True)


def test_a_data_dir_loses_the_broad_grant_and_keeps_its_owner(tmp_path):
    target = tmp_path / "library"
    target.mkdir()
    grant_like_the_share(target)
    before = dacl(target)
    assert "Authenticated Users" in before

    _tighten_acl(target)

    after = dacl(target)
    assert "Authenticated Users" not in after
    assert "BUILTIN\\Users" not in after
    assert "(I)" not in after
    import os
    flat = after.replace(" ", "")
    assert f"{os.environ['USERNAME']}:" in flat
    assert "(F)" in flat
    assert _acl_is_tight(target) is True


def test_resecond_run_leaves_the_dacl_byte_identical(tmp_path):
    target = tmp_path / "library"
    target.mkdir()
    _tighten_acl(target)
    first = dacl(target)

    _tighten_acl(target)

    assert dacl(target) == first


def test_startup_helper_tightens_the_configured_root(tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    grant_like_the_share(root)
    _tighten_data_dirs({"root_dir": str(root)})
    assert "Authenticated Users" not in dacl(root)


def test_a_missing_root_does_not_raise(tmp_path):
    # A failed target must not take the boot with it.
    _tighten_data_dirs({"root_dir": str(tmp_path / "does-not-exist")})
    assert True


def test_existing_files_lose_the_broad_grant(tmp_path):
    """(OI)(CI) does not rewrite a file already in the directory."""
    target = tmp_path / "keys"
    target.mkdir()
    key = target / "extension-key.pem"
    key.write_text("secret")
    nested = target / "devices"
    nested.mkdir()
    blob = nested / "device.wvd"
    blob.write_text("wvd")
    for path in (target, key, nested, blob):
        grant_like_the_share(path)

    _tighten_acl(target)

    for path in (target, key, nested, blob):
        assert "Authenticated Users" not in dacl(path), path


def test_a_tight_directory_still_seals_a_preexisting_loose_file(tmp_path):
    """A directory DACL that is already tight must not hide loose children.

    Bypass traverse checking opens a known path under the file ACL, so a later
    boot that only re-reads the directory would leave extension-key.pem broad.
    """
    target = tmp_path / "keys"
    target.mkdir()
    _tighten_acl(target)
    assert _acl_is_tight(target) is True

    planted = target / "extension-key.pem"
    planted.write_text("secret")
    grant_like_the_share(planted)
    assert "Authenticated Users" in dacl(planted)

    _tighten_acl(target)

    assert "Authenticated Users" not in dacl(planted)
    assert _acl_is_tight(target) is True


def test_a_tight_directory_is_not_rewritten(tmp_path, monkeypatch):
    """The early return must be real: no icacls write on an already-tight dir."""
    target = tmp_path / "library"
    target.mkdir()
    _tighten_acl(target)

    written = []
    real = subprocess.run

    def spy(cmd, *a, **k):
        if isinstance(cmd, list) and any(x in ("/inheritance:r", "/grant:r") for x in cmd):
            written.append(cmd)
        return real(cmd, *a, **k)

    monkeypatch.setattr(subprocess, "run", spy)
    _tighten_acl(target)
    assert written == []
