"""RT-DEADTOLL: the dead-link count keyed on the status, not the cause.

`expiry_where()` was `COUNT(*) ... WHERE status = 'expired'`. On the live table
that printed 45 while **56** links had in fact been answered Gone: 11 more carry
`http-410` under `status='failed'` — 7 classed `hub-offline` (the pre-RT-4XX
writer, which called every answered 4xx "the hub could not reach the origin",
lane2_direct.py:50-54) and 4 classed `expired-url` but filed `failed` because
until `expire_item` grew a producer nothing wrote `expired` at all
(jobs.py:340-345). Both writers were fixed on 2026-12-14; the rows they left are
still on the table and still invisible to the tally.

The second defect is the zero itself. `whileQueued == 0` was printed beside "a
wider pool would not have saved them", but `startedAt` and `durationMs` are
present on exactly the same **114 of 650** live rows — one writer's two stamps —
so a dead row with neither has no evidence either way, and all 11 of the extra
rows have neither. `unwitnessed` prints them as a third clause instead of folding
them into `whileQueued`, because "died while queued" is a claim the row does not
support and "we cannot tell" is.
"""

from __future__ import annotations

from hub import cli


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _status(tmp_hub):
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    return out


def _expiry_line(out):
    hits = [line for line in out if line.startswith("expiry")]
    assert len(hits) == 1, out
    return hits[0]


def test_control_the_status_bucket_is_the_narrow_one(tmp_hub):
    """Control first: an expired row is in both counts, and the two agree."""
    _enqueue(tmp_hub, "dt-expired")
    tmp_hub.db.update_item("dt-expired", status="expired",
                           startedAt="2026-12-16T02:00:00Z",
                           durationMs=4200,
                           errorClass="expired-url", errorCode="http-410")
    split = tmp_hub.db.expiry_where()
    assert split["expired"] == 1, split
    assert split["dead"] == 1 and split["filedElsewhere"] == 0, split
    assert split["afterStart"] == 1 and split["unwitnessed"] == 0, split


def test_a_410_filed_failed_is_still_a_dead_link(tmp_hub):
    """The pre-RT-4XX shape: origin answered Gone, class said hub-offline."""
    _enqueue(tmp_hub, "dt-elsewhere")
    tmp_hub.db.update_item("dt-elsewhere", status="failed",
                           errorClass="hub-offline", errorCode="http-410")
    split = tmp_hub.db.expiry_where()
    assert split["expired"] == 0, split
    assert split["dead"] == 1 and split["filedElsewhere"] == 1, split


def test_the_two_counts_add_up_over_the_cause_population(tmp_hub):
    for item_id in ("dt-mix-a", "dt-mix-b", "dt-mix-c"):
        _enqueue(tmp_hub, item_id)
    tmp_hub.db.update_item("dt-mix-a", status="expired",
                           startedAt="2026-12-16T02:00:00Z", durationMs=100,
                           errorClass="expired-url", errorCode="http-410")
    tmp_hub.db.update_item("dt-mix-b", status="expired",
                           errorClass="expired-url", errorCode="http-410")
    tmp_hub.db.update_item("dt-mix-c", status="failed",
                           errorClass="hub-offline", errorCode="http-410")
    split = tmp_hub.db.expiry_where()
    assert split["dead"] == 3, split
    assert split["expired"] + split["filedElsewhere"] == split["dead"], split
    assert split["afterStart"] + split["whileQueued"] == split["expired"], split


def test_a_410_wearing_another_class_is_counted_by_its_code(tmp_hub):
    """`expired-url` classed right but filed `failed` — the no-producer era."""
    _enqueue(tmp_hub, "dt-classed")
    tmp_hub.db.update_item("dt-classed", status="failed",
                           errorClass="expired-url", errorCode="http-410")
    assert tmp_hub.db.expiry_where()["filedElsewhere"] == 1


def test_a_substring_410_is_not_a_dead_link(tmp_hub):
    """The trap `%410%` falls into: ip410264927.ahcdn.com is an engine complaint."""
    _enqueue(tmp_hub, "dt-substring")
    tmp_hub.db.update_item(
        "dt-substring", status="cancelled", errorClass="engine-missing",
        errorCode="no widepipe engine configured for ip410264927.ahcdn.com")
    split = tmp_hub.db.expiry_where()
    assert split["dead"] == 0, split
    assert split["expired"] == 0, split


def test_a_dead_row_with_no_stamp_at_all_is_unwitnessed(tmp_hub):
    """"Died while queued" and "cannot tell" are printed, not conflated."""
    _enqueue(tmp_hub, "dt-dark")
    tmp_hub.db.update_item("dt-dark", status="expired",
                           errorClass="expired-url", errorCode="http-410")
    split = tmp_hub.db.expiry_where()
    assert split["whileQueued"] == 1, split
    assert split["unwitnessed"] == 1, split


def test_a_duration_is_an_independent_witness_of_a_run(tmp_hub):
    """startedAt and durationMs are one writer's two stamps; either one counts."""
    _enqueue(tmp_hub, "dt-witnessed")
    tmp_hub.db.update_item("dt-witnessed", status="expired",
                           durationMs=390000,
                           errorClass="expired-url", errorCode="http-410")
    split = tmp_hub.db.expiry_where()
    assert split["whileQueued"] == 1, split
    assert split["unwitnessed"] == 0, split


def test_the_line_names_the_rows_the_status_hid(tmp_hub):
    _enqueue(tmp_hub, "dt-line-a")
    _enqueue(tmp_hub, "dt-line-b")
    tmp_hub.db.update_item("dt-line-a", status="expired",
                           startedAt="2026-12-16T02:00:00Z", durationMs=100,
                           errorClass="expired-url", errorCode="http-410")
    tmp_hub.db.update_item("dt-line-b", status="failed",
                           errorClass="hub-offline", errorCode="http-410")
    line = _expiry_line(_status(tmp_hub))
    assert "2 dead link(s) (1 filed under another status)" in line, line
    assert "1 died after the pull started, 0 while still queued" in line, line
    assert "1 with no run stamp" in line, line


def test_the_pool_is_not_cleared_on_an_unwitnessed_row(tmp_hub):
    """The settled suffix must be withdrawn when the zero has no witness.

    Shaped like the live table: one dead link that was claimed and died mid-pull,
    one that was answered Gone and left no stamp at all. That is `0 while still
    queued` beside an unwitnessed row, which is the exact reading the old line got
    wrong when it cleared the pool.
    """
    _enqueue(tmp_hub, "dt-clear")
    _enqueue(tmp_hub, "dt-dark")
    tmp_hub.db.update_item("dt-clear", status="expired",
                           startedAt="2026-12-16T02:00:00Z", durationMs=100,
                           errorClass="expired-url", errorCode="http-410")
    assert "a wider pool would not have saved them" in _expiry_line(_status(tmp_hub))
    tmp_hub.db.update_item("dt-dark", status="failed",
                           errorClass="hub-offline", errorCode="http-410")
    line = _expiry_line(_status(tmp_hub))
    assert "a wider pool would not have saved them" not in line, line
    assert "a wider pool is not cleared for the 1 with no run stamp" in line, line


def test_an_older_expiry_dict_keeps_the_line_but_loses_the_verdict(tmp_hub,
                                                                   monkeypatch):
    """Back-compat, tightened by RT-EXPIREDIALECT: three keys is not a zero.

    This arm used to demand the exoneration on the thin dialect, which is exactly
    the claim the thin dialect cannot support — it never counted the dark rows.
    """
    _enqueue(tmp_hub, "dt-old")
    tmp_hub.db.update_item("dt-old", status="expired",
                           startedAt="2026-12-16T02:00:00Z",
                           errorClass="expired-url", errorCode="http-410")
    real_get = cli.get

    def three_keys(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict) and isinstance(body.get("expiry"), dict):
            body = dict(body)
            body["expiry"] = {key: value for key, value in body["expiry"].items()
                              if key in ("expired", "afterStart", "whileQueued")}
        return status, body

    monkeypatch.setattr(cli, "get", three_keys)
    line = _expiry_line(_status(tmp_hub))
    assert line == ("expiry   1 dead link(s): 1 died after the pull started, "
                    "0 while still queued - a wider pool is not cleared: dark "
                    "rows uncounted by this hub"), line
