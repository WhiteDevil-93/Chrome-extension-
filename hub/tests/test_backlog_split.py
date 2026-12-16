"""RT-BACKLOGSPLIT: `backlog` was not the queue, and the screen let it look like one.

Measured live 2026-12-16: `table 795: 4 queued, 4 downloading, ...` printed two
lines above `backlog 8  to present 4  at browser 0`, and nothing reconciled the 4
and the 8. The arithmetic was always right — `db.ACTIVE_BACKLOG_STATUSES` is
queued+connecting+downloading+resuming — but the WORD overstated the queue, and the
operator's standing ask is that the queued tally be the number of URLs waiting. The
worst case is in this repo's own test corpus: one item `downloading` and nothing
queued answered `backlog 1  to present 0  at browser 0`, which reads as a queue of
one waiting on a browser when nothing was waiting at all.

The clause therefore appears only when something is MOVING — when the backlog
equals the queue there is nothing to explain — and the two numbers print even when
they do not add up to the backlog, so a discrepancy is visible rather than
reconciled by a definition the operator has to trust.

All arms are offline: `/health`, `/api/summary` and `/api/lanes` are stubbed,
because the sentence under test is arithmetic over keys the hub already sends.
"""

import pytest

from hub import cli


def _summary(monkeypatch, *, queued=0, downloading=0, backlog=None,
             to_present=None, at_browser=0, extra=None, send_backlog=True):
    counts = {"queued": queued, "downloading": downloading}
    if backlog is None:
        backlog = queued + downloading
    body = {"total": queued + downloading, "statusCounts": counts}
    if send_backlog:
        body["activeBacklog"] = backlog
    if to_present is not None:
        body["toPresent"] = to_present
    if at_browser is not None:
        body["atBrowser"] = at_browser
    body.update(extra or {})

    def fake_get(base, token, path, timeout=8.0):
        if path == "/health":
            return 200, {"status": "ok", "version": "0", "port": 1,
                         "uptime": 1, "instance": "test"}
        if path.startswith("/api/summary"):
            return 200, body
        if path.startswith("/api/lanes"):
            return 200, {"records": 0, "hosts": 0, "census": {}, "entries": []}
        return 200, {}

    monkeypatch.setattr(cli, "get", fake_get)
    out = []
    assert cli.verb_status("http://h", "t", out.append) == cli.EXIT_OK
    lines = [line for line in out if line.startswith("backlog")]
    assert len(lines) == 1, out
    return lines[0]


def test_control_the_hub_counts_the_backlog_as_queued_plus_moving(monkeypatch):
    # Control: the number on the screen is the hub's own key, unmodified.
    line = _summary(monkeypatch, queued=4, downloading=4)
    assert line.startswith("backlog 8"), line
    assert "4 queued, 4 moving" in line, line


def test_a_mixed_backlog_reconciles_the_two_numbers_the_screen_shows(monkeypatch):
    line = _summary(monkeypatch, queued=4, downloading=4, to_present=4, at_browser=0)
    assert line == ("backlog 8 (4 queued, 4 moving)  to present 4  "
                    "at browser 0"), line


def test_a_backlog_of_only_moving_work_stops_looking_like_a_queue(monkeypatch):
    # The corpus's own worst case, quoted in the module docstring.
    line = _summary(monkeypatch, queued=0, downloading=1, to_present=0, at_browser=0)
    assert "backlog 1 (0 queued, 1 moving)" in line, line


def test_a_pure_queue_gets_no_clause_because_there_is_nothing_to_explain(monkeypatch):
    line = _summary(monkeypatch, queued=3, downloading=0, to_present=3, at_browser=0)
    assert line == "backlog 3  none of it handed to a browser yet (hub next starts the dispense)", line
    assert "moving" not in line, line


def test_a_hub_that_started_the_dispense_still_shows_the_split(monkeypatch):
    line = _summary(monkeypatch, queued=2, downloading=2, to_present=1, at_browser=1)
    assert line == "backlog 4 (2 queued, 2 moving)  to present 1  at browser 1", line


def test_a_backlog_that_does_not_add_up_is_shown_rather_than_hidden(monkeypatch):
    # If the hub's backlog definition ever widens beyond queued+moving, the line
    # says 9 against 4+4 rather than quietly re-deriving the total.
    line = _summary(monkeypatch, queued=4, downloading=4, backlog=9, to_present=4)
    assert line.startswith("backlog 9 (4 queued, 4 moving)"), line


def test_an_empty_table_still_gets_the_all_clear(monkeypatch):
    line = _summary(monkeypatch, queued=0, downloading=0, to_present=0, at_browser=0)
    assert line == "backlog 0  nothing queued, nothing in flight", line


def test_an_old_hub_that_reports_no_backlog_changes_nothing(monkeypatch):
    line = _summary(monkeypatch, queued=1, downloading=0, send_backlog=False,
                    to_present=None, at_browser=None)
    assert line == "backlog 0  nothing queued, nothing in flight", line
