"""RT-TAILSIFT: `hub tail failed` printed fifteen QUEUED rows and called it a failure page.

The premise was measured live 2026-12-16 on hub `c90c36647563` (port 18790, the only
hub that has ever run this code): `hub tail failed` printed 15 rows, every one of them
`queued`, and zero failures, over a table holding 33 real failures. The footer said
`(newest 15 of 870 rows in the table; ...)` — which was honest, but only because the
note beneath it admitted the hub had ignored `?status=`. The reason is that an old hub
ignores the parameter AND applies `?limit=15` to the unfiltered table, so the answer is
"the newest fifteen rows of anything". RT-TAILSTATUS's own detection fired, printed its
apology, and then printed the wrong fifteen rows anyway: the check SPOKE and did not
SIFT, and the founding question of the filter — "the newest fifteen FAILURES" — went
unasked on the one build that ignores it.

Shape of the fix: when the rows prove the filter was ignored, ask `/api/jobs` again
WITHOUT the filter at a bounded limit and sift the status here. Cost is one extra lean
GET (~546 KB at 742 rows, 243 ms on loopback, both measured), paid only by a hub that
ignored the filter — a restarted hub pays nothing and its behaviour is byte-identical.

Control rule, per contract: arm 1 is the positive control — a hub that DOES filter must
pay exactly one `/api/jobs` request and print no note. The old-hub arms are only
allowed to claim the sift because the control proves the request count moves from two
to one with the hub's build, not with the CLI's mood.
"""

import pytest

from hub import cli

SCAN = cli.TAIL_SCAN_LIMIT
JOB_PATH = "/api/jobs?limit=15&status=failed"
SCAN_PATH = f"/api/jobs?limit={SCAN}"


def _row(item_id, status, **extra):
    row = {"itemId": item_id, "status": status}
    row.update(extra)
    return row


@pytest.fixture
def stub(monkeypatch):
    """Install a path-keyed `cli.get` and hand back the list of paths it was asked."""
    def install(routes):
        calls = []

        def fake_get(base, token, path, **kw):
            calls.append(path)
            return routes.get(path, (404, {}))

        monkeypatch.setattr(cli, "get", fake_get)
        return calls
    return install


def _notes(lines):
    """Both dialects of the apology: the sift note says the hub IGNORES the filter, the
    fallback wording (re-read unavailable) says the hub IGNORED it."""
    return [line for line in lines
            if "?status=" in line and ("ignores" in line or "ignored" in line)]


def _ids(lines, prefix="s-"):
    return [line.split()[0] for line in lines if line.startswith(prefix)]


# ---------------------------------------------------------------- control


def test_control_a_filtering_hub_pays_one_request_and_no_note(stub):
    """A hub that filters must see ONE /api/jobs and hear no apology from the CLI.

    This is the arm that keeps the extra GET honest: two requests here would mean the
    sift is unconditional and every healthy hub is paying for the old one's bug.
    """
    calls = stub({
        JOB_PATH: (200, [_row("ctl-b", "failed", errorClass="hub-offline"),
                         _row("ctl-a", "failed", errorClass="auth-wall")]),
        "/api/summary": (200, {"total": 40, "statusCounts": {"failed": 2}}),
    })
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append, status="failed")
    assert code == cli.EXIT_OK, lines
    assert calls == [JOB_PATH, "/api/summary"], calls
    text = "\n".join(lines)
    assert not _notes(lines), lines
    assert "note:" not in text, text
    assert "(newest 2 of 2 failed rows;" in text, text


# ------------------------------------------------------------ the sift


def test_an_ignored_filter_asks_again_and_prints_only_the_status(stub):
    """The live defect, closed: the hub answered queued rows, the CLI prints failures.

    The wide re-read is deliberately mixed and newest-first — the shape `/api/jobs`
    actually answers — so this asserts the sift preserves order, not just membership.
    """
    calls = stub({
        JOB_PATH: (200, [_row(f"s-q{i}", "queued") for i in range(15)]),
        SCAN_PATH: (200, [
            _row("s-q0", "queued"),
            _row("s-fail-new", "failed", errorClass="not-found"),
            _row("s-q1", "queued"),
            _row("s-fail-old", "failed", errorClass="hub-offline"),
            _row("s-c1", "complete"),
        ]),
        "/api/summary": (200, {"total": 5,
                               "statusCounts": {"failed": 2, "queued": 2}}),
    })
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append, status="failed")
    assert code == cli.EXIT_OK, lines
    assert calls == [JOB_PATH, SCAN_PATH, "/api/summary"], calls
    assert _ids(lines, "s-q") == [], lines          # no queued row survived the sift
    assert _ids(lines) == ["s-fail-new", "s-fail-old"], lines
    printed = [line for line in lines if line.startswith("s-")]
    assert all(" failed " in f" {line} " for line in printed), printed
    # The denominator is the FILTERED population, because the rows printed really are
    # that status — "of 5 rows in the table" would describe the reply that was thrown away.
    footer = [line for line in lines if line.startswith("(newest")][0]
    assert footer.startswith("(newest 2 of 2 failed rows;"), footer
    notes = _notes(lines)
    assert len(notes) == 1, lines                   # exactly once, never twice
    assert "answered other statuses too" not in "\n".join(lines), lines
    assert "sifted out of its 5 rows" in notes[0], notes[0]
    assert "restart it onto the build that filters" in notes[0], notes[0]


def test_a_status_nobody_has_in_this_hub_still_answers_coherently(stub):
    """The sift can legitimately find nothing. That is a page of zero, not a crash."""
    narrow = "/api/jobs?limit=15&status=expired"   # the asked status, in the asked path
    calls = stub({
        narrow: (200, [_row("s-c1", "complete"), _row("s-q1", "queued")]),
        SCAN_PATH: (200, [_row("s-c1", "complete"), _row("s-q1", "queued")]),
        "/api/summary": (200, {"total": 2, "statusCounts": {"complete": 1, "queued": 1}}),
    })
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append, status="expired")
    assert code == cli.EXIT_OK, lines
    assert calls == [narrow, SCAN_PATH, "/api/summary"], calls
    text = "\n".join(lines)
    assert "tail: no expired rows in this hub" in text, text
    assert "(newest 0 of 0 expired rows; no rows to stamp;" in text, text
    notes = _notes(lines)
    assert len(notes) == 1 and "sifted out of its 2 rows" in notes[0], lines


def test_a_scan_at_its_limit_names_the_bound_it_hit(stub):
    """>= TAIL_SCAN_LIMIT rows back is "the newest N rows it has", not "all your data"."""
    wide = [_row("s-fail", "failed", errorClass="proxy-down")]
    wide += [_row(f"s-q{i}", "queued") for i in range(SCAN - 1)]
    calls = stub({
        JOB_PATH: (200, [_row("s-q0", "queued")]),
        SCAN_PATH: (200, wide),
        "/api/summary": (200, {"total": SCAN + 900, "statusCounts": {"failed": 41}}),
    })
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append, status="failed")
    assert code == cli.EXIT_OK, lines
    assert calls == [JOB_PATH, SCAN_PATH, "/api/summary"], calls
    notes = _notes(lines)
    assert len(notes) == 1, lines
    assert f"sifted out of the newest {SCAN} rows it has" in notes[0], notes[0]
    # The population stays the hub's own count even when the scan could not see all of it.
    assert "(newest 1 of 41 failed rows;" in "\n".join(lines), lines


# ------------------------------------------------------------- non-regression


def test_an_unfiltered_tail_never_pays_for_the_second_read(stub):
    """No status asked, no sift: the second GET is bought by the filter alone."""
    calls = stub({
        "/api/jobs?limit=15": (200, [_row("s-q0", "queued"),
                                    _row("s-fail", "failed", errorClass="hub-offline")]),
        "/api/summary": (200, {"total": 2, "statusCounts": {"failed": 1}}),
    })
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append)
    assert code == cli.EXIT_OK, lines
    assert calls == ["/api/jobs?limit=15", "/api/summary"], calls
    assert not _notes(lines), lines
    assert "(newest 2 of 2 rows in the table;" in "\n".join(lines), lines


def test_a_second_read_that_fails_falls_back_to_the_old_words(stub):
    """If the re-read itself fails, the rows printed are still the hub's answer and the
    note degrades to the sentence RT-TAILSTATUS wrote — never to silence."""
    calls = stub({
        JOB_PATH: (200, [_row("s-q0", "queued"), _row("s-q1", "queued")]),
        # SCAN_PATH deliberately absent: the stub answers (404, {}) as an absent route.
        "/api/summary": (200, {"total": 2, "statusCounts": {}}),
    })
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append, status="failed")
    assert code == cli.EXIT_OK, lines
    assert calls == [JOB_PATH, SCAN_PATH, "/api/summary"], calls
    assert _ids(lines) == ["s-q0", "s-q1"], lines
    notes = _notes(lines)
    assert len(notes) == 1, lines
    assert "answered other statuses too" in notes[0], notes[0]
    assert "of 2 rows in the table" in "\n".join(lines), lines
