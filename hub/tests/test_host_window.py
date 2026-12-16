"""RT-HOSTWINDOW: a window wider than the table is the whole table.

RT-HOSTS prints the failure census with its window attached, because on a 100k-row
database `last 1500 per status` is the only honest way to read `x250`. Measured
live 2026-12-16 the table holds **936** rows and `hostWindow` is **1500**, so the
line advertises a truncated census that is in fact complete — the same shape of
error RT-LANEWINDOW closed on the other side, a window claim the population does
not support. When the window covers every row, say so; the number stops being a
warning about coverage and becomes the population.
"""

from __future__ import annotations

from hub import cli


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _hosts_line(tmp_hub):
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    lines = [line for line in out if line.startswith("hosts ")]
    assert len(lines) == 1, out
    return lines[0]


def _stub(tmp_hub, monkeypatch, summary):
    real_get = cli.get

    def patched(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict) and body.get("hosts"):
            body = dict(body)
            body["hosts"] = dict(summary)
            # hostWindow and total sit beside `hosts`, not inside it; None means
            # "this hub does not report the key at all".
            for key in ("hostWindow", "total"):
                if key in summary:
                    if summary[key] is None:
                        body.pop(key, None)
                    else:
                        body[key] = summary[key]
        return status, body

    monkeypatch.setattr(cli, "get", patched)
    return real_get


def _census():
    return {"failed": [{"host": "cdn.gff.network", "count": 7}],
            "expired": [{"host": "cdn.gff.network", "count": 250}]}


def test_control_a_narrow_window_still_names_the_window(tmp_hub, monkeypatch):
    """Control first: a real 100k-style case keeps RT-HOSTS's wording."""
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=1500, total=9000))
    line = _hosts_line(tmp_hub)
    assert "last 1500 per status" in line, line
    assert "every row" not in line, line


def test_a_window_wider_than_the_table_says_so(tmp_hub, monkeypatch):
    """The defect: 1500 scanned, 936 exist, and the line implies truncation."""
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=1500, total=936))
    line = _hosts_line(tmp_hub)
    assert "last 1500" not in line, line
    assert "census over every row" in line, line


def test_a_window_exactly_the_table_is_the_table(tmp_hub, monkeypatch):
    """Boundary: window == total is covered, not truncated by one row."""
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=936, total=936))
    assert "census over every row" in _hosts_line(tmp_hub)


def test_a_hub_that_omits_total_falls_back_to_the_window(tmp_hub, monkeypatch):
    """No total to compare against: the window wording survives, nothing crashes.

    Noted while writing this arm, and deliberately not fixed here: the same stub
    with `total="?"` raises at cli.py:808 (`int(summary.get("total") or 0)`) before
    the hosts line is ever reached — the CLI's own `table ... ?` print dialect is a
    value `hub status` cannot re-ingest. A hub that sends no `total` at all sends
    None, which the guard below handles, so the crash is latent, not live.
    """
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=1500, total=None))
    line = _hosts_line(tmp_hub)
    assert "last 1500 per status" in line, line
    assert "census over every row" not in line, line


def test_a_hub_that_reports_no_window_still_prints_the_census(tmp_hub,
                                                             monkeypatch):
    """No window, no note — the census itself is the payload."""
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=None, total=936))
    line = _hosts_line(tmp_hub)
    assert "cdn.gff.network x7" in line, line
    assert "per status" not in line and "census" not in line, line


def _lines(tmp_hub):
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    return out


def _boot_lines(lines):
    return [line for line in lines if line.startswith("build   booted")]


def test_control_a_real_total_still_prints_the_build_line(tmp_hub):
    """Control first: an int total, and RT-BUILDTAG's line is unchanged."""
    lines = _boot_lines(_lines(tmp_hub))
    assert len(lines) == 1, lines
    assert "row(s)" in lines[0], lines


def test_a_non_numeric_total_no_longer_crashes_the_screen(tmp_hub, monkeypatch):
    """The ValueError at cli.py:808, one stub away from the operator's terminal."""
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=1500, total="?"))
    assert _boot_lines(_lines(tmp_hub)) == [], _lines(tmp_hub)


def test_a_missing_total_does_not_claim_a_zero_denominator(tmp_hub, monkeypatch):
    """`total` absent used to become 0: "wrote 117 of 0 row(s); 0 predate it"."""
    _stub(tmp_hub, monkeypatch, dict(_census(), hostWindow=1500, total=None))
    assert _boot_lines(_lines(tmp_hub)) == [], _lines(tmp_hub)
