"""Sealing has to reach files that are not the directory or the db itself.

(OI)(CI) on a directory does not rewrite children, and the database seal has
to run after SQLite creates -wal/-shm. These checks do not need icacls.
"""

import os
from pathlib import Path

from hub.__main__ import _tighten_acl
from hub.db import HubDB


def test_a_tight_directory_still_seals_existing_files(tmp_path, monkeypatch):
    target = tmp_path / "keys"
    target.mkdir()
    (target / "extension-key.pem").write_bytes(b"k")
    nested = target / "devices"
    nested.mkdir()
    (nested / "device.wvd").write_bytes(b"w")
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "leave-me.txt").write_bytes(b"x")
    link = target / "alias"
    link.symlink_to(outside, target_is_directory=True)

    monkeypatch.setattr(os, "name", "nt")
    monkeypatch.setenv("USERNAME", "anon3")

    def is_tight(path):
        # Previous boot sealed the containers; the credential files were not.
        # Use the path object itself: constructing a new Path after os.name is
        # patched to "nt" builds a Windows path, and is_dir() on that is wrong
        # for a POSIX temp directory.
        return path.is_dir() and not path.is_symlink()

    monkeypatch.setattr("hub.__main__._acl_is_tight", is_tight)
    grants = []

    def run(cmd, *args, **kwargs):
        if isinstance(cmd, list) and "/grant:r" in cmd:
            grants.append(cmd[1])

        class R:
            stdout = ""
            returncode = 0

        return R()

    monkeypatch.setattr("hub.__main__.subprocess.run", run)
    _tighten_acl(target)

    assert str(target / "extension-key.pem") in grants
    assert str(nested / "device.wvd") in grants
    # Already-tight containers are not rewritten, and the link is not followed
    # (icacls would rewrite the target outside this tree).
    assert str(target) not in grants
    assert str(nested) not in grants
    assert str(link) not in grants
    assert str(outside / "leave-me.txt") not in grants


def test_wal_and_shm_are_sealed_after_they_exist(tmp_path, monkeypatch):
    import hub.db as dbmod

    sealed = []
    real_chmod = os.chmod

    def spy(path, mode):
        assert Path(path).exists()
        sealed.append(Path(path).name)
        real_chmod(path, mode)

    monkeypatch.setattr(dbmod.os, "chmod", spy)

    def open_db():
        sealed.clear()
        database = HubDB(tmp_path / "hub.db")
        try:
            assert "hub.db" in sealed
            assert "hub.db-wal" in sealed
            assert "hub.db-shm" in sealed
        finally:
            database.conn.close()

    open_db()  # new file: WAL appears on the first migrate write
    open_db()  # restart: a clean close deleted -wal/-shm; the pragma recreates them
