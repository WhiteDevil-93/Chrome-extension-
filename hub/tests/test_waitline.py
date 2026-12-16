"""RT-WAITLINE: `hub status` blamed a browser for a full worker pool.

The waiting line said "oldest URL no browser has opened" no matter what the
truth was. Measured on the live table 2026-12-16: 4 rows downloading at the
default pool width of 4 (`_max_workers_from_env`, `ABL_HUB_MAX_WORKERS`,
clamped 1..8), and 2 rows queued whose `updated_at` still equalled
`created_at` — claimed by nobody, because the pump had no free thread. In
`hidden_pull` mode the hub is the thing that opens the URL, so the sentence
pointed the operator at a browser that was never going to arrive.

The width was never on the wire, so the CLI could not say it without lying.
These tests pin the stamp, the two sentences, and the back-compat answer for a
hub whose build does not report a width at all.

RT-WAITCLOCK later moved one of those sentences. The pool line now owns the
width and the cause ("full, the queue waits here") and the waiting line owns the
clock alone, so saturation is stated once on the screen instead of twice; the
browser clause survives, but only in the branch where the pool is provably not
the blocker, which is the invariant this file was written to hold.
"""

import pytest

from hub import app as app_module
from hub import cli


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


@pytest.fixture(autouse=True)
def _pump_down_before_the_rows(tmp_hub):
    """RT-WAITLINERACE: stop the hub's worker pump before these tests make rows.

    Every test here fakes a queue state by stamping rows with
    `db.update_item(status=...)`, and a stamped `downloading` holds no thread —
    so a live pump is free to take the one queued waiter, while the two
    pool-full arms assert an exact count of both halves at once
    (`statusCounts["downloading"] == width` and the exact
    `pool   N wide  N busy` line). Measured
    2026-12-16 on the full suite: 986 collected, 984 passed, and the only two
    failures were these two tests. They pass 7/7 in isolation and 2/2 across
    three repeat runs including one under a six-way CPU load, so the race is
    real but narrow — and a narrow race in the suite is a defect in the test,
    not in the hub.

    Setting the event is not enough on its own: `job_worker`
    (`app.py:1680-1742`) dispatches with `executor.submit`, so a row can be
    picked by the pass already in flight. Joining the thread is what the
    fixture's own teardown does (`conftest.py:111-119`), so the wait is bounded,
    and the loop's `executor.shutdown(..., cancel_futures=True)` drops anything
    that was still pending.
    """
    tmp_hub.app.state.worker_stop.set()
    thread = tmp_hub.app.state.worker_handle.get("thread")
    if thread is not None:
        thread.join(timeout=8)
    assert thread is None or not thread.is_alive(), "the worker pump never stopped"
    yield


def _lines(collector):
    return [line for line in collector if line]


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    assert response.json().get("duplicate") is False


def _summary(tmp_hub):
    response = tmp_hub.client.get("/api/summary")
    assert response.status_code == 200, response.text
    return response.json()


def test_control_the_summary_reports_its_worker_width(tmp_hub):
    """Control first: the route answers and the width is a real number."""
    _enqueue(tmp_hub, "wl-1")
    body = _summary(tmp_hub)
    width = body.get("maxWorkers")
    assert isinstance(width, int), body
    assert 1 <= width <= 8, body


def test_the_width_comes_from_the_environment_not_a_literal(monkeypatch):
    """The pump's width is what the operator set, clamped to one box."""
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "3")
    assert app_module._max_workers_from_env() == 3
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "garbage")
    assert app_module._max_workers_from_env() == 4
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "100")
    assert app_module._max_workers_from_env() == 8
    monkeypatch.setenv("ABL_HUB_MAX_WORKERS", "0")
    assert app_module._max_workers_from_env() == 1


def test_the_stamp_matches_the_width_the_pump_would_use(tmp_hub):
    """No second source of truth: the wire value is the function's value."""
    _enqueue(tmp_hub, "wl-stamp")
    assert _summary(tmp_hub)["maxWorkers"] == app_module._max_workers_from_env()


def test_a_full_pool_names_the_pool_and_stops_blaming_a_browser(tmp_hub, hub_base):
    """Width many downloading + one queued => the queue is the blocker."""
    _enqueue(tmp_hub, "wl-wait")
    width = _summary(tmp_hub)["maxWorkers"]
    for index in range(width):
        item_id = f"wl-busy-{index}"
        _enqueue(tmp_hub, item_id)
        tmp_hub.db.update_item(item_id, status="downloading")
    assert _summary(tmp_hub)["statusCounts"].get("downloading") == width
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append)
    text = "\n".join(_lines(out))
    assert code == cli.EXIT_OK, text
    # RT-WAITCLOCK: the pool line owns the cause and the width; the waiting line
    # owns the clock. Saturation is stated exactly once on the screen, which is
    # what these two arms used to spread across two lines.
    assert f"pool   {width} wide  {width} busy  - full, the queue waits here" in text, text
    assert "waiting  oldest queued URL" in text, text
    assert text.count("full") == 1, text
    assert "no browser has opened" not in text, text


def test_a_half_empty_pool_does_not_blame_the_pool(tmp_hub, hub_base):
    """Width exists but threads are free: the old sentence stays true."""
    _enqueue(tmp_hub, "wl-idle")
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append)
    text = "\n".join(_lines(out))
    assert code == cli.EXIT_OK, text
    assert "no browser has opened" in text, text
    assert "full" not in text, text


def test_an_older_hub_that_reports_no_width_keeps_the_browser_sentence(
        tmp_hub, hub_base, monkeypatch):
    """Back-compat: a hub predating the stamp must not be lectured about pools."""
    _enqueue(tmp_hub, "wl-old")
    width = _summary(tmp_hub)["maxWorkers"]
    for index in range(width):
        item_id = f"wl-old-busy-{index}"
        _enqueue(tmp_hub, item_id)
        tmp_hub.db.update_item(item_id, status="downloading")
    real_get = cli.get

    def without_width(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict) and "maxWorkers" in body:
            body = {key: value for key, value in body.items()
                    if key != "maxWorkers"}
        return status, body

    monkeypatch.setattr(cli, "get", without_width)
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append)
    text = "\n".join(_lines(out))
    assert code == cli.EXIT_OK, text
    assert "no browser has opened" in text, text
    # A hub with no width cannot prove saturation, so nothing may claim it.
    assert "pool" not in text, text
    assert "full" not in text, text


def test_nothing_queued_prints_no_waiting_line(tmp_hub, hub_base):
    """A hub with no queued row has no waiter to describe."""
    _enqueue(tmp_hub, "wl-done")
    tmp_hub.db.update_item("wl-done", status="complete")
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append)
    text = "\n".join(_lines(out))
    assert code == cli.EXIT_OK, text
    assert "waiting" not in text, text
