"""RT-RETRYSIFT: the two lines `hub retry` grew, pinned as pure functions.

The sweep's count was the defect: on the live hub (c90c36647563, 2026-12-16)
`/api/jobs?status=failed` answered the WHOLE table — 863 rows, of which 33 are
failed — so the preview said "would re-arm 863 row(s)" and the write POSTed all of
them. Sifting the reply fixes the count; these two lines make the new count
explainable, because "33" on its own still does not say whether they are worth
re-arming.

Measured justification for the history line, same minute, 863 rows: 159 carry
`retryAttempt >= 1` and only 36 completed — 121 are terminal again (66
expired-url/http-410, 25 signing-expired, 20 hub-offline/yt-dlp-exit-1). Re-arming
is a re-fetch, not a repair.
"""

from hub import cli


def _row(status="failed", cls="hub-offline", attempt=0):
    return {"status": status, "errorClass": cls, "retryAttempt": attempt}


def test_control_the_census_counts_classes_in_order_of_size():
    rows = [_row(cls="hub-offline"), _row(cls="hub-offline"),
            _row(status="expired", cls="expired-url"),
            _row(cls="not-found")]
    assert cli._class_census(rows) == (
        "classes: hub-offline x2, expired-url x1, not-found x1")


def test_the_census_counts_classes_because_codes_carry_whole_urls():
    # Measured in the live corpus: one `signing-expired` errorCode is a signed
    # m3u8 URL and runs past 150 characters, so class+code would not fit a line.
    rows = [{"status": "expired", "errorClass": "signing-expired",
             "errorCode": "link dead before engine: HTTP 410 (playlist link expired)"},
            {"status": "expired", "errorClass": "signing-expired",
             "errorCode": "https://video-pr.xhcdn.com/key=MMg4K0EXjBknhuWu1Dm"
                          "+iA,end=1797087600/data=102.214.228.59/media=hls4.m3u8"}]
    line = cli._class_census(rows)
    assert line == "classes: signing-expired x2", line
    assert "http-410" not in line and "m3u8" not in line, line


def test_a_long_tail_is_counted_not_truncated_silently():
    rows = ([_row(cls="hub-offline")] * 3
            + [_row(cls="not-found"), _row(cls="proxy-down"),
               _row(cls="engine-missing"), _row(cls="auth-wall"),
               _row(cls="blocked-cors")])
    line = cli._class_census(rows)
    assert line.startswith("classes: hub-offline x3, auth-wall x1"), line
    assert "(+2 more class(es))" in line, line
    # Ties break on the class name, so the two hidden ones are named by the tail.
    assert line.count(" x1") == 3, line
    assert "not-found" not in line and "proxy-down" not in line, line


def test_no_classes_means_no_line_rather_than_a_loud_empty_one():
    assert cli._class_census([]) == ""
    assert cli._class_census([{"status": "failed"},
                              {"status": "failed", "errorClass": "   "}]) == ""


def test_the_history_line_separates_a_death_from_a_decision():
    rows = [_row("failed", attempt=1), _row("expired", attempt=2),
            _row("failed", attempt=1), _row("complete", attempt=1),
            _row("cancelled", attempt=1)]
    assert cli._rearm_history(rows) == (
        "re-arm history: 5 row(s) in this answer already carry retryAttempt >= 1 "
        "- 3 terminal again, 1 completed")


def test_no_re_armed_rows_means_no_history_claim():
    # The live measured shape, for contrast: 159 / 121 terminal again / 36 done.
    assert cli._rearm_history([]) == ""
    # `retryAttempt >= 1` is the caller's filter (the sweep applies it), so a single
    # failed row here reads as one death and no rescue.
    assert "1 terminal again, 0 completed" in cli._rearm_history(
        [_row("failed", attempt=0)])
