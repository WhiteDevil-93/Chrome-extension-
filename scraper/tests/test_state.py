"""State: crash is a pause, not a restart."""

from __future__ import annotations

from scraper.core.state import State, default_state_path


def test_frontier_order_is_the_work_order(tmp_path):
    with State(tmp_path / "s.db", clock=const_clock) as state:
        state.push("http://127.0.0.1:9/c", due_at=999.0)
        state.push("http://127.0.0.1:9/a", due_at=1.0)
        state.push("http://127.0.0.1:9/b", due_at=1.0)
        assert [item.url for item in state.pending()] == [
            "http://127.0.0.1:9/a",
            "http://127.0.0.1:9/b",
            "http://127.0.0.1:9/c",
        ]
        assert [item.url for item in state.pending(limit=1)] == ["http://127.0.0.1:9/a"]


def test_pending_can_be_scoped_to_one_host(tmp_path):
    with State(tmp_path / "s.db", clock=const_clock) as state:
        state.push("http://127.0.0.1:9/a")
        state.push("http://localhost:9/a")
        assert [item.url for item in state.pending(host="localhost")] == ["http://localhost:9/a"]


def test_requeue_is_refused_for_queued_and_for_settled(tmp_path):
    with State(tmp_path / "s.db", clock=const_clock) as state:
        assert state.push("http://127.0.0.1:9/a") is True
        assert state.push("http://127.0.0.1:9/a") is False
        state.mark_visited("http://127.0.0.1:9/b", "page", "harvested")
        assert state.push("http://127.0.0.1:9/b") is False


def test_settling_moves_a_url_out_of_the_frontier_in_one_step(tmp_path):
    with State(tmp_path / "s.db", clock=const_clock) as state:
        state.push("http://127.0.0.1:9/a")
        state.mark_visited("http://127.0.0.1:9/a", "media", "m3u8")
        assert state.counts() == {"frontier": 0, "visited": 1}
        assert state.is_visited("http://127.0.0.1:9/a") is True
        assert state.visited_for_host("127.0.0.1") == ["http://127.0.0.1:9/a"]


def test_reopening_the_file_resumes_the_exact_queue(tmp_path):
    path = tmp_path / "s.db"
    with State(path, clock=const_clock) as state:
        state.push("http://127.0.0.1:9/1")
        state.push("http://127.0.0.1:9/2")
        state.push("http://127.0.0.1:9/3")
        state.mark_visited("http://127.0.0.1:9/1", "page", "ok")
        before = [item.url for item in state.pending()]
    with State(path, clock=const_clock) as reopened:
        assert [item.url for item in reopened.pending()] == before
        assert reopened.counts() == {"frontier": 2, "visited": 1}
        assert reopened.is_visited("http://127.0.0.1:9/1") is True


def test_depth_and_parent_survive_the_round_trip(tmp_path):
    with State(tmp_path / "s.db", clock=const_clock) as state:
        state.push("http://127.0.0.1:9/child", depth=2, parent="http://127.0.0.1:9/gallery")
        item = state.pending()[0]
        assert (item.depth, item.parent, item.host) == (
            2,
            "http://127.0.0.1:9/gallery",
            "127.0.0.1",
        )


def test_kv_ledger_round_trips_and_filters_by_prefix(tmp_path):
    with State(tmp_path / "s.db", clock=const_clock) as state:
        assert state.kv_get("halt:cdn.test") is None
        state.kv_set("halt:cdn.test", {"reason": "consecutive-vacancy", "next": 44})
        state.kv_set("policy:cdn.test", {"soft404": "generator-template"})
        assert state.kv_get("halt:cdn.test") == {"reason": "consecutive-vacancy", "next": 44}
        state.kv_set("halt:cdn.test", {"reason": "budget-exhausted", "next": 60})
        assert state.kv_get("halt:cdn.test")["next"] == 60
        assert set(state.kv_all("halt:")) == {"halt:cdn.test"}
        assert len(state.kv_all()) == 2


def test_a_state_file_creates_its_own_directory(tmp_path, monkeypatch):
    """sqlite will not make a directory, so a first run must not need one made by hand.

    This is the fresh-machine case: the default path points at
    ``~/.scraper``, which does not exist until the first thing that opens state
    makes it. Without the parent mkdir, ``connect`` raises
    ``OperationalError: unable to open database file`` and the run dies before
    it has fetched anything.
    """
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "never" / "made" / "state.sqlite3"))
    path = default_state_path()
    assert not path.parent.exists()
    with State(path, clock=const_clock) as state:
        assert state.push("http://127.0.0.1:9/a") is True
        assert state.counts() == {"frontier": 1, "visited": 0}
    assert path.exists()


def const_clock() -> float:
    return 100.0
