"""RT-BOOTLOG: the hub's boot policy lines were printed into a void.

Measured while writing it: the hub runs as `pythonw -m hub.desktop_app` behind
`Start-Process -RedirectStandardOutput hub/hub-live.log -RedirectStandardError
hub/hub-live.err.log`, and after a full boot BOTH files were **0 bytes** — the
GUI-subsystem host has no console, and whatever pythonw does with a "redirect"
to a process with no console handles is not our problem. What is our problem is
that the same code under `python -m hub` prints a policy block nobody in the
desktop run ever sees:

    SOCKS proxy from config: 127.0.0.1:9055
    [hub] reclaimed N item row(s) left mid-download by a stopped hub
    [hub] swept N orphan .part file(s) from A:\\Downloads\\Ablierated
    [hub] retention: item rows kept (retention_days 0); ledger trimmed to 1000 events

RT-POSTURE and RT-RETAIN each re-published one field on /health. That fixes the
two fields it touches and leaves the sweep, the reclaim and the re-seal warnings
unreachable, so the general fix is a capture in the process: a tee on stdout and
stderr for the length of the boot, a ring buffer, and one guarded read route.

The control rule applies here too: a lane where the tee captured nothing proves
nothing about the ring, so every assertion below starts from a print that is
quoted back.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from hub import bootlog, cli

# The wiring that is not reachable from a unit call: attach() lives inside
# boot_server() so BOTH entry points get it, and freeze() lives in each entry
# point after its last print. A refactor that drops one of them silently goes
# back to 0-byte logs, and no HTTP assertion would notice.
_HERE = Path(__file__).resolve().parent


def _source(name: str) -> str:
    """Entry-point source, read from the package dir — tests/ is a sibling of
    hub/hub/, not inside it."""
    return (_HERE.parent / "hub" / name).read_text(encoding="utf-8")


MAIN_SRC = _source("__main__.py")
DESKTOP_SRC = _source("desktop_app.py")


@pytest.fixture
def armed():
    """A clean capture window in this process, restored afterwards.

    Reset puts the real sys.stdout/sys.stderr back, so pytest's own capture is
    never left wrapped in a tee we abandoned.
    """
    bootlog.reset()
    yield bootlog
    bootlog.reset()


# --------------------------------------------------------------------- control


def test_control_a_printed_boot_line_comes_back(armed, capsys):
    """Positive control for the whole lane: the line the hub prints is the line
    the ring holds, and the console still gets it."""
    assert armed.attach() is True
    print("[hub] retention: item rows kept (retention_days 0)")
    armed.freeze()
    out = capsys.readouterr().out
    assert "retention: item rows kept" in out            # pass-through unbroken
    assert armed.captured() is True
    assert armed.frozen() is True
    assert armed.lines() == ["[hub] retention: item rows kept (retention_days 0)"]


def test_the_tee_delegates_the_stream_interface_it_does_not_own(armed):
    """uvicorn's handler and pystray reach for .encoding/.buffer/.fileno(); an
    AttributeError raised inside someone else's print() is a boot failure caused
    by a logging nicety."""
    armed.attach()
    real = armed._state["saved"]["stdout"]
    assert sys.stdout is not real                          # wrapped while attached
    assert sys.stdout.encoding == getattr(real, "encoding", sys.stdout.encoding)
    assert sys.stdout.writable() is getattr(real, "writable", lambda: True)()


# ------------------------------------------------------------------- the capture


def test_stderr_lines_are_tagged_and_still_pass_through(armed, capsys):
    armed.attach()
    print("no seal key", file=sys.stderr)
    armed.freeze()
    assert "no seal key" in capsys.readouterr().err
    assert armed.lines() == ["[stderr] no seal key"]


def test_freeze_puts_the_real_streams_back_and_stops_recording(armed):
    """The doctrine in code: worker prints are volume, not policy. Without this
    the ring scrolls the retention line out within a few downloads."""
    armed.attach()
    print("[hub] swept 3 orphan .part file(s)")
    real = armed._state["saved"]["stdout"]
    assert armed.freeze() is True
    assert sys.stdout is real
    print("[hub] worker chatter that is not boot policy")
    assert armed.lines() == ["[hub] swept 3 orphan .part file(s)"]
    # A second freeze is a no-op, not a restore of an already-restored stream.
    assert armed.freeze() is False


def test_attach_is_idempotent_per_process(armed):
    """boot_server() runs once per process; a re-attach would double the tee and
    record every line twice."""
    assert armed.attach() is True
    assert armed.attach() is False


def test_a_ring_that_fills_reports_what_it_dropped(armed):
    """The cap is the reason lines can be lost, so the loss is counted rather
    than silent — an operator reading `+41 dropped` knows the boot was noisy."""
    armed.attach(limit=3)
    for index in range(5):
        print(f"line {index}")
    armed.freeze()
    body = armed.snapshot()
    assert body["lines"] == ["line 2", "line 3", "line 4"]
    assert body["count"] == 3 and body["dropped"] == 2 and body["limit"] == 3


def test_no_console_at_all_still_records(monkeypatch, capsys):
    """The exact desktop failure mode: under pythonw with no redirect, sys.stdout
    is None and print() is a silent no-op. The ring must still fill."""
    bootlog.reset()
    monkeypatch.setattr(sys, "stdout", None)
    assert bootlog.attach() is True
    print("[hub] reclaimed 2 item row(s)")
    bootlog.freeze()
    try:
        assert bootlog.lines() == ["[hub] reclaimed 2 item row(s)"]
    finally:
        bootlog.reset()
    capsys.readouterr()


def test_partial_line_without_a_newline_is_not_lost(armed):
    """A print(..., end=\"\") at the end of boot is still a line the operator
    should get; freeze() drains the buffer rather than dropping it."""
    armed.attach()
    print("[hub] nonce: abc123", end="")
    armed.freeze()
    assert armed.lines() == ["[hub] nonce: abc123"]


# ---------------------------------------------------------------- the falsifier


def test_falsifier_a_process_that_captured_nothing_says_so(armed):
    """An empty list reads like a silent boot; captured:false is the honest
    answer and its action is a restart. This is the arm the live hub answers
    today, before it is restarted onto this build."""
    body = armed.posture()
    assert body["captured"] is False
    assert body["frozen"] is False
    assert body["count"] == 0 and body["dropped"] == 0
    assert armed.snapshot()["lines"] == []
    assert armed.freeze() is False              # nothing attached to freeze


# ------------------------------------------------------------------- the routes


def test_health_carries_the_bootlog_shape_and_moves_with_state(tmp_hub, armed):
    """Per request from live module state — the hard-coding falsifier is a print
    changing the answer without a restart."""
    headers = {"authorization": f"Bearer {tmp_hub.config['token']}"}

    cold = tmp_hub.client.get("/health", headers=headers).json()["bootlog"]
    assert cold["captured"] is False

    armed.attach()
    print("[hub] swept 1 orphan .part file(s)")
    warm = tmp_hub.client.get("/health", headers=headers).json()["bootlog"]
    assert warm["captured"] is True
    # >=, not ==: uvicorn's own warning lines are inside the window while the
    # test server is alive, and the ring records what it is given.
    assert warm["count"] >= cold["count"] + 1
    assert warm["frozen"] is False

    armed.freeze()
    assert tmp_hub.client.get("/health", headers=headers).json()["bootlog"]["frozen"] is True


def test_api_bootlog_returns_the_lines_and_demands_the_token(tmp_hub, armed):
    headers = {"authorization": f"Bearer {tmp_hub.config['token']}"}
    armed.attach()
    print("[hub] retention: pruned 0 item row(s)")
    print("SOCKS proxy from config: 127.0.0.1:9055")
    armed.freeze()

    body = tmp_hub.client.get("/api/bootlog", headers=headers).json()
    assert body["captured"] is True and body["frozen"] is True
    assert body["lines"][-1] == "SOCKS proxy from config: 127.0.0.1:9055"

    # ?lines is the tail an operator asks for, and a foreign value cannot make
    # the route dump the whole ring or 500.
    assert tmp_hub.client.get("/api/bootlog?lines=1", headers=headers).json()["lines"] == \
        ["SOCKS proxy from config: 127.0.0.1:9055"]
    assert len(tmp_hub.client.get("/api/bootlog?lines=nonsense",
                                 headers=headers).json()["lines"]) == 2

    refused = tmp_hub.client.get("/api/bootlog",
                                headers={"authorization": "Bearer wrong"})
    assert refused.status_code == 403
    assert refused.json()["code"] == "bad-token"


# ---------------------------------------------------------------------- the CLI


def _run_cli(monkeypatch, status, body, argv=("bootlog",)):
    seen = {}

    def fake_get(base, token, path, timeout=8.0):
        seen["path"] = path
        return status, body

    monkeypatch.setattr(cli, "get", fake_get)
    lines = []
    code = cli.run(list(argv), base="http://127.0.0.1:1", token="t", out=lines.append)
    return code, lines, seen


def test_cli_bootlog_prints_the_captured_lines(monkeypatch):
    code, lines, seen = _run_cli(monkeypatch, 200, {
        "captured": True, "frozen": True, "count": 2, "limit": 240, "dropped": 0,
        "lines": ["[hub] swept 3 orphan .part file(s)", "[hub] nonce: abc123"]})
    assert seen["path"] == "/api/bootlog"
    assert code == cli.EXIT_OK
    assert "  [hub] swept 3 orphan .part file(s)" in lines
    assert any("2 shown of 2 captured" in line and "frozen" in line for line in lines)


def test_cli_bootlog_distinguishes_a_dead_hub_from_an_old_one(monkeypatch):
    """get() never raises for exactly this reason: 'start it' and 'restart it'
    are different operator actions and a terminal must say which."""
    code, lines, _ = _run_cli(monkeypatch, 0, {})
    assert code == cli.EXIT_NO_HUB and "no hub answering" in lines[0]

    code, lines, _ = _run_cli(monkeypatch, 404, {"detail": "Not Found"})
    assert code == cli.EXIT_NO_HUB and "predates the boot log" in lines[0]

    code, lines, _ = _run_cli(monkeypatch, 403, {"error": "unauthorized",
                                                 "code": "bad-token"})
    assert code == cli.EXIT_NO_TOKEN and "refused this token" in lines[0]


def test_cli_bootlog_names_the_uncaptured_case_as_a_restart(monkeypatch):
    code, lines, _ = _run_cli(monkeypatch, 200, {"captured": False, "lines": []})
    assert code == cli.EXIT_OK
    assert "nothing captured" in lines[0] and "restart the hub" in lines[0]


def test_cli_bootlog_takes_a_line_count_and_refuses_nonsense(monkeypatch):
    _code, lines, seen = _run_cli(monkeypatch, 200, {"captured": True, "lines": ["a"]},
                                  argv=("bootlog", "5"))
    assert seen["path"] == "/api/bootlog?lines=5"
    code, lines, _ = _run_cli(monkeypatch, 200, {}, argv=("bootlog", "five"))
    assert code == cli.EXIT_BAD_ARGS and "not a line count" in lines[0]


# ----------------------------------------------------------------------- wiring


def test_both_entry_points_are_wired_and_the_boot_is_closed():
    """The regression this whole lane exists for was invisible: the code printed
    correctly and nothing received it. Pin the capture and the freeze sites so a
    refactor of the entry points cannot quietly drop them."""
    assert "from . import __version__, bootlog" in MAIN_SRC
    assert MAIN_SRC.count("bootlog.attach()") == 1
    assert MAIN_SRC.index("bootlog.attach()") < MAIN_SRC.index("cfg_socks = socks_from_config(cfg)")
    # headless, tray and the pystray-less fallback: every path that blocks closes
    # its capture, or the ring turns into a scroll-back of worker output.
    assert MAIN_SRC.count("bootlog.freeze()") == 3
    assert "from . import bootlog" in DESKTOP_SRC
    assert DESKTOP_SRC.count("bootlog.freeze()") == 2
