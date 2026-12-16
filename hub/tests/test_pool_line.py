"""RT-POOLLINE: the pool width was printed by one branch of one line, and only when
saturation was already provable.

Measured live 2026-12-16 on hub instance c90c36647563, queue full:

    table 811: 10 queued, 4 downloading, ...
    backlog 14 (10 queued, 4 moving)  to present 10  at browser 0
    waiting  10 URL(s) queued behind a full worker pool (4 of 4 busy): oldest 9m 49s

Free one thread and the SAME hub answers `waiting  oldest URL no browser has
opened: 9m 49s` — no width anywhere on the screen. The width is the whole point of
the operator's own experiment (RT-WIDENESS in app.py: "try 2 then 4", set by
ABL_HUB_MAX_WORKERS, clamped 1..8, garbage falling back to the default of 4 in
silence), so the one number that would have confirmed a restart took effect was
printed only in the case where it was already obvious, and nowhere at all while a
queue trickled.

`busy` is the hub's own in-flight set, not `downloading` alone:
db.ACTIVE_BACKLOG_STATUSES is queued+connecting+downloading+resuming and
db.py:2775 selects `status IN ('downloading','connecting','resuming')` for the same
purpose. Measured before this change: connecting and resuming have no writer in
this build (no CONNECTING/RESUMING use outside their protocol.py declarations, 0 of
813 live rows carry either), so the number is identical today and the shared
definition is what stops the saturation test going quietly wrong the first time a
lane stamps one.

All arms are offline: `/health`, `/api/summary` and `/api/lanes` are stubbed.
"""

import pytest

from hub import cli


def _status(monkeypatch, *, queued=0, downloading=0, connecting=0, resuming=0,
            max_workers="absent", source="absent", age=589):
    counts = {"queued": queued, "downloading": downloading}
    if connecting:
        counts["connecting"] = connecting
    if resuming:
        counts["resuming"] = resuming
    backlog = queued + connecting + downloading + resuming
    body = {"total": backlog, "statusCounts": counts,
            "activeBacklog": backlog, "toPresent": queued, "atBrowser": 0}
    if max_workers != "absent":
        body["maxWorkers"] = max_workers
    if source != "absent":
        body["workersSource"] = source
    if age is not None:
        body["oldestUnpresentedAgeSec"] = age

    def fake_get(base, token, path, timeout=8.0):
        if path == "/health":
            return 200, {"status": "ok", "version": "0", "port": 1,
                         "instance": "test", "uptime": 1}
        if path.startswith("/api/summary"):
            return 200, body
        if path.startswith("/api/lanes"):
            return 200, {"records": 0, "hosts": 0, "census": {}, "entries": []}
        return 200, {}

    monkeypatch.setattr(cli, "get", fake_get)
    out = []
    assert cli.verb_status("http://h", "t", out.append) == cli.EXIT_OK
    pool = [line for line in out if line.startswith("pool")]
    assert len(pool) <= 1, out
    waiting = [line for line in out if line.startswith("waiting")]
    return (pool[0] if pool else None), waiting[0] if waiting else None, out


def test_control_a_full_pool_prints_the_width_it_is_full_of(monkeypatch):
    # Control: the live case, quoted in the docstring — the width must be there,
    # and it must be the hub's number unmodified.
    pool, waiting, _ = _status(monkeypatch, queued=10, downloading=4, max_workers=4)
    assert pool == "pool   4 wide  4 busy  - full, the queue waits here", pool
    # RT-WAITCLOCK: the pool line owns the width and the cause; the waiting line
    # owns the clock and says nothing else when the pool is the blocker.
    assert waiting == "waiting  oldest queued URL 9m 49s", waiting


def test_the_width_survives_a_thread_freeing_up(monkeypatch):
    # The fix, measured: one busy worker and a queue behind it used to leave the
    # width off the screen entirely, because the only place it was printed was the
    # branch that proved saturation.
    pool, waiting, out = _status(monkeypatch, queued=10, downloading=1, max_workers=4)
    assert pool == "pool   4 wide  1 busy", pool
    # Not full: the browser is the only remaining cause, so it is named once here
    # and the width still appears exactly once on the whole screen.
    assert waiting == ("waiting  oldest queued URL 9m 49s"
                       " - no browser has opened it"), waiting
    assert sum(1 for line in out if "4 wide" in line) == 1, out


def test_the_width_is_readable_with_an_empty_table(monkeypatch):
    # The operator verifying a restart with ABL_HUB_MAX_WORKERS set does it with
    # nothing running, which is precisely the state that used to say nothing.
    pool, waiting, _ = _status(monkeypatch, queued=0, downloading=0, max_workers=2,
                               age=None)
    assert pool == "pool   2 wide  0 busy", pool
    assert waiting is None, waiting


def test_connecting_and_resuming_occupy_a_worker_like_the_hub_thinks(monkeypatch):
    # db.ACTIVE_BACKLOG_STATUSES and db.py:2775 both count these as in flight; the
    # saturation test read `downloading` alone and would have called this pool
    # half-empty.
    pool, waiting, _ = _status(monkeypatch, queued=3, downloading=1, connecting=1,
                               max_workers=2)
    assert pool == "pool   2 wide  2 busy  - full, the queue waits here", pool
    assert waiting == "waiting  oldest queued URL 9m 49s", waiting


def test_a_resuming_row_alone_is_busy_work(monkeypatch):
    pool, _, _ = _status(monkeypatch, queued=1, resuming=2, max_workers=2)
    assert pool == "pool   2 wide  2 busy  - full, the queue waits here", pool


def test_an_old_hub_that_never_measured_the_width_gets_no_line(monkeypatch):
    # No maxWorkers key means the build does not know it; printing 4 would be the
    # CLI's guess, not the hub's measurement.
    pool, waiting, _ = _status(monkeypatch, queued=4, downloading=4)
    assert pool is None, waiting
    # No width on this hub, so "full" is unprovable and the clock carries the
    # browser clause by default.
    assert waiting == ("waiting  oldest queued URL 9m 49s"
                       " - no browser has opened it"), waiting


def test_a_hub_that_names_the_widths_source_has_it_printed(monkeypatch):
    # Additive key: a hub that says where its width came from gets it printed, so
    # `default 4` and `env 4` stop looking identical.
    pool, _, _ = _status(monkeypatch, queued=0, downloading=0, max_workers=4,
                         source="env ABL_HUB_MAX_WORKERS")
    assert pool == "pool   4 wide (env ABL_HUB_MAX_WORKERS)  0 busy", pool


def test_a_zero_width_is_printed_and_both_lines_agree_about_it(monkeypatch):
    # The clamp is the server's job (1..8 in app.py), so a hub reporting 0 is
    # already odd; the CLI's duty is to print it rather than guess, and to make the
    # pool line and the waiting line mean the same thing by "full".
    pool, waiting, _ = _status(monkeypatch, queued=3, downloading=0, max_workers=0)
    assert pool == "pool   0 wide  0 busy  - full, the queue waits here", pool
    # Agreement, now stated once: `full` is true on the pool line, so the clock
    # carries no browser clause.
    assert waiting == "waiting  oldest queued URL 9m 49s", waiting


def test_the_screen_states_saturation_exactly_once(monkeypatch):
    # The point of RT-WAITCLOCK. Before it, a full pool printed `4 busy` on the
    # pool line AND `4 of 4 busy` on the waiting line, and said "full" twice; the
    # queued count appeared four times across the screen.
    _, _, out = _status(monkeypatch, queued=10, downloading=4, max_workers=4)
    text = "\n".join(out)
    assert text.count("busy") == 1, text
    assert text.count("full") == 1, text
    assert text.count("9m 49s") == 1, text
