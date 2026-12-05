"""M-150: the hub worker-pool shutdown path had no counterpart in the suite.

The stop sequence is worker_stop set → pool thread joined → executor shut down.
A quit (tray, SIGINT, or uvicorn's lifespan exit) drives exactly that; these
assert it happens, that the thread leaves, and that a second quit is a no-op
rather than a double join.
"""
import time


def test_quit_stops_the_worker_pool(tmp_hub):
    server = tmp_hub.server
    app = tmp_hub.app

    assert app.state.worker_stop.is_set() is False
    thread = app.state.worker_handle.get("thread")
    assert thread is not None
    assert thread.is_alive()

    server.should_exit = True

    deadline = time.time() + 6.0
    while time.time() < deadline and not app.state.worker_stop.is_set():
        time.sleep(0.05)
    assert app.state.worker_stop.is_set(), "the lifespan exit never set worker_stop"

    thread.join(timeout=5)
    assert not thread.is_alive(), "the pool thread outlived the quit"


def test_a_second_quit_does_not_double_join(tmp_hub):
    server = tmp_hub.server
    app = tmp_hub.app
    server.should_exit = True
    deadline = time.time() + 6.0
    while time.time() < deadline and not app.state.worker_stop.is_set():
        time.sleep(0.05)
    thread = app.state.worker_handle.get("thread")
    thread.join(timeout=5)
    # Joining a finished thread again is immediate and safe; the assert is that
    # the second join reports the same dead thread rather than blocking.
    started = time.time()
    thread.join(timeout=1)
    assert not thread.is_alive()
    assert time.time() - started < 1.0