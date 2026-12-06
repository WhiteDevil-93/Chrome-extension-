"""One hub.db, one hub: the single-instance lock.

The field failure: two `python -m hub` processes pointed at the same directory
shared one SQLite file. Both workers polled and claimed the same item rows, and
the loser's every progress write landed as "database is locked".
"""
import pytest
from hub.__main__ import acquire_db_lock


def test_a_second_live_holder_is_refused(tmp_path):
    db = tmp_path / "hub.db"
    first = acquire_db_lock(db)
    try:
        with pytest.raises(SystemExit) as excinfo:
            acquire_db_lock(db)
        assert "already owns" in str(excinfo.value)
        assert "hub.db" in str(excinfo.value)
    finally:
        first.close()


def test_the_lock_records_the_holder_pid(tmp_path):
    db = tmp_path / "hub.db"
    import os
    first = acquire_db_lock(db)
    try:
        # Read through the holding handle: the lock covers the file region, so
        # a second handle would hit the same PermissionError a rival hub does.
        first.seek(0)
        assert first.read().strip() == str(os.getpid())
        lock = db.with_name(db.name + ".lock")
        assert lock.exists()
    finally:
        first.close()


def test_releasing_the_lock_lets_the_next_hub_take_over(tmp_path):
    # A hub that died never blocks its successor: the OS releases the lock
    # with the handle, so a fresh acquisition succeeds.
    db = tmp_path / "hub.db"
    first = acquire_db_lock(db)
    first.close()
    second = acquire_db_lock(db)
    second.close()

def test_socks_from_config_trims_and_defaults():
    from hub.__main__ import socks_from_config

    assert socks_from_config({"socks_proxy": "  127.0.0.1:9050  "}) == "127.0.0.1:9050"
    assert socks_from_config({}) is None
    assert socks_from_config({"socks_proxy": "   "}) is None
