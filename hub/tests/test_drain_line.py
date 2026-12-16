"""RT-DRAIN: nothing on the screen said how long the queue would take, and the
formula the code names gives the wrong answer.

`app.py:_max_workers_from_env` names the reason the pool width matters at all —
"roughly rank/width x mean service time" — and no surface ever computed it.
Measured live 2026-12-16 on hub c90c36647563 with 21 queued at width 4:

    median pull over the last 50 rows ....... 19.4 s   -> projects  1.7 min
    oldest row already waiting .............. 1056 s   -> waited 17.6 min

The projection was ten times smaller than the wait already suffered. Two causes,
both measured in the same minute: in the last 60 min this hub retired **97**
URL(s) and took on **113** — arrival pressure a service time cannot see — and the
service-time column is 13x skewed (median 19.4 s against mean 262.4 s) because a
300 MB segment pull and a 4 KB thumbnail share it. So a mean-based ETA would have
been worse than the median, not better.

The line therefore projects from the observed RETIREMENT rate over a fixed wall
window, counts a row retired on any status in `db.TERMINAL_STATUSES` (a row leaves
the queue when it dies, not only when it succeeds — 44 of those 97 died on a dead
link), and prints arrivals beside it so the number cannot be read as a promise.

Arms are offline: `cli.get` is stubbed and `now_epoch` pins the clock, so the
window does not depend on when the suite runs.
"""

import datetime

from hub import cli

NOW = datetime.datetime(2026, 12, 16, 13, 0, 0, tzinfo=datetime.timezone.utc)
NOW_EPOCH = NOW.timestamp()


def _stamp(minutes_ago):
    return (NOW - datetime.timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _row(status="complete", *, created=200, updated=10):
    """One row; `created`/`updated` are minutes before the pinned NOW."""
    return {"status": status, "createdAt": _stamp(created), "updatedAt": _stamp(updated)}


def _drain(monkeypatch, rows, queued=20, *, window_min=60, status_code=200, body=None):
    payload = rows if body is None else body

    def fake_get(base, token, path, timeout=8.0):
        return status_code, payload

    monkeypatch.setattr(cli, "get", fake_get)
    out = []
    cli.drain_line("http://h", "t", queued, out.append,
                   window_min=window_min, now_epoch=NOW_EPOCH)
    assert len(out) <= 1, out
    return out[0] if out else None


def test_control_a_retirement_rate_projects_the_queue(monkeypatch):
    # 60 terminal rows inside a 60-minute window is 1.00/min, so 20 queued drain
    # in 20 minutes. The control pins the arithmetic before any wording is argued
    # — including the minutes-to-seconds conversion this line exists to get right.
    rows = [_row(updated=m) for m in range(1, 61)]
    line = _drain(monkeypatch, rows, queued=20)
    assert line.startswith("drain  ~20m 0s for 20 queued URL at 1.00/min"), line
    assert "(60 retired, 0 arrived in 60 min)" in line, line


def test_only_a_queue_taking_on_more_than_it_retires_gets_the_caveat(monkeypatch):
    draining = ([_row(updated=m) for m in range(1, 31)]
                + [_row(status="queued", created=5, updated=5) for _ in range(10)])
    line = _drain(monkeypatch, draining, queued=30)
    assert "(30 retired, 10 arrived in 60 min)" in line, line
    assert "growing" not in line, line

    growing = ([_row(updated=m) for m in range(1, 31)]
               + [_row(status="queued", created=5, updated=5) for _ in range(40)])
    line2 = _drain(monkeypatch, growing, queued=30)
    assert "(30 retired, 40 arrived in 60 min - the queue is growing)" in line2, line2


def test_a_window_with_no_retirement_projects_nothing_rather_than_dividing_by_zero(monkeypatch):
    rows = [_row(status="queued", created=10, updated=5), _row(updated=900)]
    line = _drain(monkeypatch, rows, queued=7)
    assert line == ("drain  nothing retired in the last 60 min - no rate to project "
                    "the 7 queued URL from"), line


def test_a_row_that_retired_before_the_window_does_not_count(monkeypatch):
    rows = [_row(updated=m) for m in (1, 2, 3)] + [_row(updated=90), _row(updated=61)]
    line = _drain(monkeypatch, rows, queued=3)
    assert "(3 retired," in line, line
    assert "at 0.05/min" in line, line


def test_a_dead_link_leaves_the_queue_so_it_counts_as_retired(monkeypatch):
    # db.TERMINAL_STATUSES, not "complete": 44 of the 97 retired in the measured
    # hour were `expired`, and a queue that drains into failures still drains.
    rows = ([_row(status=st, updated=slot)
             for st, slot in (("expired", 5), ("failed", 6), ("cancelled", 7),
                              ("complete", 8))]
            + [_row(status="downloading", created=9, updated=9)])
    line = _drain(monkeypatch, rows, queued=4)
    assert "(4 retired, 1 arrived in 60 min)" in line, line


def test_arrival_is_when_the_row_was_created_not_when_it_last_moved(monkeypatch):
    rows = [_row(created=900, updated=5), _row(created=10, updated=9)]
    line = _drain(monkeypatch, rows, queued=2)
    assert "(2 retired, 1 arrived in 60 min)" in line, line


def test_an_unreadable_stamp_is_ignored_rather_than_guessed(monkeypatch):
    rows = [_row(updated=5), _row(updated=6),
            {"status": "complete", "createdAt": None, "updatedAt": ""},
            {"status": "complete", "createdAt": "not a date", "updatedAt": "nope"},
            "not even a row"]
    line = _drain(monkeypatch, rows, queued=2)
    assert "(2 retired, 0 arrived in 60 min)" in line, line


def test_a_hub_that_cannot_answer_the_lean_list_gets_no_line(monkeypatch):
    # /api/jobs empty, missing or wrong-shaped must not fabricate a rate, and must
    # not raise: the caller is a status screen.
    assert _drain(monkeypatch, [], queued=5) is None
    assert _drain(monkeypatch, [_row(updated=3)], queued=5, status_code=405,
                  body={"detail": "Method Not Allowed"}) is None
    assert _drain(monkeypatch, [_row(updated=3)], queued=5,
                  body={"rows": []}) is None


def test_the_window_is_the_operators_rather_than_the_halls(monkeypatch):
    # A quiet 20 min on top of a busy hour: the default window reads the hour, and
    # the operator can widen it without the line becoming fiction.
    rows = [_row(updated=m) for m in (5, 6)] + [_row(updated=m) for m in range(70, 120)]
    narrow = _drain(monkeypatch, rows, queued=4, window_min=60)
    wide = _drain(monkeypatch, rows, queued=4, window_min=120)
    assert "(2 retired," in narrow, narrow
    assert "(52 retired," in wide, wide
    assert "0.03/min" in narrow and "0.43/min" in wide, (narrow, wide)


def _summary(queued, *, backlog=None, downloading=0, total=30):
    counts = {"queued": queued, "downloading": downloading, "complete": 14}
    return {"total": total, "statusCounts": counts,
            "activeBacklog": backlog if backlog is not None else queued + downloading,
            "toPresent": queued, "atBrowser": 0, "maxWorkers": 4,
            "oldestUnpresentedAgeSec": 900 if queued else None}


def _hub_get(summary, jobs, calls, *, jobs_status=200):
    def fake_get(base, token, path, timeout=8.0):
        calls.append(path)
        if path == "/health":
            return 200, {"status": "ok", "version": "0", "port": 1,
                         "instance": "test", "uptime": 1}
        if path.startswith("/api/summary"):
            return 200, summary
        if path.startswith("/api/lanes"):
            return 200, {"records": 0, "hosts": 0, "census": {}, "entries": []}
        if path.startswith("/api/jobs"):
            return jobs_status, jobs
        return 200, {}
    return fake_get


def test_status_asks_the_lean_list_only_when_something_is_queued(monkeypatch):
    """The one arm that goes through `verb_status`, so the clock is pinned here.

    `drain_line` falls back to `time.time()` when no `now_epoch` is passed, and the
    rows below are stamped against the module's fixed `NOW`. Measured: this arm
    passed the full suite at ~13:5xZ and has been deterministically red since
    ~14:2xZ, because a 60-minute wall window slid off 12:00-12:59Z stamps. It was
    never clock-independent, whatever the module docstring claims.
    """
    monkeypatch.setattr(cli.time, "time", lambda: NOW_EPOCH)
    jobs = [_row(updated=m) for m in range(1, 61)]
    calls = []
    monkeypatch.setattr(cli, "get", _hub_get(_summary(12, downloading=4), jobs, calls))
    out = []
    assert cli.verb_status("http://h", "t", out.append) == cli.EXIT_OK
    lines = [ln for ln in out if ln.startswith("drain")]
    assert len(lines) == 1, out
    assert "for 12 queued URL" in lines[0], lines
    assert any(p.startswith("/api/jobs") for p in calls), calls
    # Ordering is load-bearing: the projection belongs with the pool, above the
    # waiting clock it is explaining.
    order = [ln.split(" ", 1)[0] for ln in out]
    assert order.index("pool") < order.index("drain") < order.index("waiting"), order

    # Nothing queued: the projection is not asked for, so the extra round trip is
    # not paid on an idle hub.
    calls2 = []

    def idle_get(base, token, path, timeout=8.0):
        calls2.append(path)
        if path == "/health":
            return 200, {"status": "ok", "version": "0", "port": 1,
                         "instance": "test", "uptime": 1}
        if path.startswith("/api/summary"):
            return 200, _summary(0, backlog=0, total=14)
        if path.startswith("/api/lanes"):
            return 200, {"records": 0, "hosts": 0, "census": {}, "entries": []}
        raise AssertionError(f"idle hub should not be asked {path}")

    monkeypatch.setattr(cli, "get", idle_get)
    out2 = []
    assert cli.verb_status("http://h", "t", out2.append) == cli.EXIT_OK
    assert not [ln for ln in out2 if ln.startswith("drain")], out2
    assert not any(p.startswith("/api/jobs") for p in calls2), calls2
