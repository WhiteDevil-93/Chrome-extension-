"""RT-CLIRETRY: the terminal could count the dead rows and do nothing about them.

Fifteen verbs today, and until now fourteen of them either asked a question or
(marked / deleted / added) one thing. Nothing in `hub.cli` could re-arm a row:
the Retry button lives in the console (`/api/retry`, RT-RETRY + RT-BULK, one
POST for the whole batch), and the CLI is the surface the operator reaches when
the browser is the thing they are trying not to touch. The shape it was written
for is the one measured in `retry_item`'s own docstring — 148 `failed` rows, 79
of them `hub-offline`, i.e. the hub not listening when the lane tried to work —
where the damage is a number on screen and the remedy needs a click per row.

Measured on the live table 2026-12-16: `failed` and `expired` rows sit terminal
forever unless something re-arms them, and `/api/jobs` had no status filter, so a
shell could only fetch the table to find them (656 rows, 202 of them failed in
that same measurement). So this lands with the filter as well as the verb:
`db.list_items(status=...)` → `/api/jobs?status=failed`, `latest` applied AFTER
the filter so a page means "the newest n OF that status".

Control rule: the route is proven to re-arm before any verb is allowed to claim
it does. The refusal paths are asserted as refusals, not silences — a hub that
ignored the new query parameter answers with other statuses (an unknown query
param is ignored, not an error), and the verb says so instead of trusting it.
"""

import pytest

from hub import cli


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _enqueue(tmp_hub, item_id, *, url=None):
    # The pool would race every assertion below: a re-armed row with no origin
    # behind it is picked up at once and walks out of `queued` on its own.
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": url or f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text


def _settle(tmp_hub, item_id, status, **fields):
    tmp_hub.db.update_item(item_id, status=status, **fields)


def _run(tmp_hub, hub_base, *argv, out=None):
    lines = out if out is not None else []
    code = cli.run(list(argv), base=hub_base, token=tmp_hub.config["token"],
                   out=lines.append)
    return code, lines


# ---------------------------------------------------------------- control


def test_control_the_route_rearms_a_failed_row(tmp_hub, pair_token):
    """/api/retry works before the verb is allowed to say it does.

    The row also proves what a re-arm is made of: back to `queued`, the error
    pair cleared, and the try counter moved — which is what makes the same
    itemId re-runnable instead of a second copy of the file.
    """
    _enqueue(tmp_hub, "item-ctl")
    _settle(tmp_hub, "item-ctl", "failed", errorClass="hub-offline", errorCode="connect")

    answer = tmp_hub.client.post("/api/retry", json={"itemIds": ["item-ctl"]})

    assert answer.status_code == 200, answer.text
    assert answer.json()["retried"] == ["item-ctl"], answer.json()
    row = tmp_hub.db.get_item("item-ctl")
    assert row["status"] == "queued", row
    assert row["retryAttempt"] == 1, row
    assert row["errorClass"] is None and row["errorCode"] is None, row


# ---------------------------------------------------------------- the verb


def test_hub_retry_names_one_row_and_prints_the_tally(tmp_hub, pair_token, hub_base):
    _enqueue(tmp_hub, "item-one")
    _settle(tmp_hub, "item-one", "failed")

    code, out = _run(tmp_hub, hub_base, "retry", "item-one")

    assert code == cli.EXIT_OK, out
    assert any(line.startswith("retried 1 row(s)") for line in out), out
    assert tmp_hub.db.get_item("item-one")["status"] == "queued"


def test_hub_retry_failed_sweeps_the_rows_the_hub_names(tmp_hub, pair_token, hub_base):
    """The whole point: no id typed, no table fetched by hand.

    `complete` and `expired` are untouched because only `--failed` was named —
    and the untouched rows are the falsifier for a sweep that quietly asked for
    everything, which is what a client-side filter over an unfiltered
    /api/jobs would have done on a bigger table.
    """
    for item_id, status in (("item-a", "failed"), ("item-b", "failed"),
                            ("item-c", "complete"), ("item-d", "expired")):
        _enqueue(tmp_hub, item_id)
        _settle(tmp_hub, item_id, status)

    code, out = _run(tmp_hub, hub_base, "retry", "--failed")

    assert code == cli.EXIT_OK, out
    assert tmp_hub.db.get_item("item-a")["status"] == "queued"
    assert tmp_hub.db.get_item("item-b")["status"] == "queued"
    assert tmp_hub.db.get_item("item-c")["status"] == "complete"
    assert tmp_hub.db.get_item("item-d")["status"] == "expired"
    assert any(line.startswith("retried 2 row(s)") for line in out), out


def test_two_flags_widen_the_sweep(tmp_hub, pair_token, hub_base):
    for item_id, status in (("item-f1", "failed"), ("item-f2", "failed"),
                            ("item-e1", "expired")):
        _enqueue(tmp_hub, item_id)
        _settle(tmp_hub, item_id, status)

    code, out = _run(tmp_hub, hub_base, "retry", "--failed", "--expired")

    assert code == cli.EXIT_OK, out
    assert any(line.startswith("retried 3 row(s)") for line in out), out
    assert tmp_hub.db.get_item("item-e1")["status"] == "queued"


def test_an_id_and_a_flag_do_not_double_up(tmp_hub, pair_token, hub_base):
    """retry_many dedups, but the verb must not ask for the same row twice."""
    _enqueue(tmp_hub, "item-both")
    _settle(tmp_hub, "item-both", "failed")

    code, out = _run(tmp_hub, hub_base, "retry", "item-both", "--failed")

    assert code == cli.EXIT_OK, out
    assert any(line.startswith("retried 1 row(s)") for line in out), out
    assert "asked 1" in out[0], out


def test_a_row_the_hub_has_never_seen_is_said_so(tmp_hub, pair_token, hub_base):
    code, out = _run(tmp_hub, hub_base, "retry", "item-ghost")

    assert code == cli.EXIT_OK, out
    assert any("no such row" in line for line in out), out


def test_a_refused_row_carries_the_state_that_blocked_it(tmp_hub, pair_token, hub_base):
    """`complete` is refused with its status, and the verb repeats it."""
    _enqueue(tmp_hub, "item-done")
    _settle(tmp_hub, "item-done", "complete")

    code, out = _run(tmp_hub, hub_base, "retry", "item-done")

    assert code == cli.EXIT_OK, out
    assert any("not-retryable: complete" in line for line in out), out
    assert tmp_hub.db.get_item("item-done")["status"] == "complete"


def test_a_sweep_with_nothing_dead_does_not_knock(tmp_hub, pair_token, hub_base,
                                                  monkeypatch):
    _enqueue(tmp_hub, "item-alive")
    posted = []
    monkeypatch.setattr(cli, "post",
                        lambda *args, **kwargs: posted.append(args) or (200, {}))

    code, out = _run(tmp_hub, hub_base, "retry", "--failed")

    assert code == cli.EXIT_OK, out
    assert out == ["retry: nothing to re-arm (failed)"], out
    assert posted == [], posted


@pytest.mark.parametrize("argv,needle", [
    (["retry"], "usage:"),
    (["retry", "--cancelled"], "unknown flag"),
])
def test_words_the_verb_refuses_before_the_wire(tmp_hub, pair_token, hub_base,
                                                monkeypatch, argv, needle):
    """`cancelled` is not re-armable at all (a deliberate stop), so it is not a
    sweep this verb offers — naming it is a typo, and a typo is EXIT_BAD_ARGS."""
    monkeypatch.setattr(cli, "post",
                        lambda *args, **kwargs: pytest.fail("posted after a bad word"))
    code, out = _run(tmp_hub, hub_base, *argv)
    assert code == cli.EXIT_BAD_ARGS, out
    assert any(needle in line for line in out), out


def test_help_answers_the_verb_without_a_request(tmp_hub, pair_token, hub_base,
                                                 monkeypatch):
    monkeypatch.setattr(cli, "get",
                        lambda *args, **kwargs: pytest.fail("asked the hub on --help"))
    code, out = _run(tmp_hub, hub_base, "retry", "--help")
    assert code == cli.EXIT_OK, out
    assert any(line.startswith("usage: hub retry") for line in out), out


def test_a_hub_that_ignored_the_filter_is_sifted_not_trusted(tmp_hub, pair_token,
                                                             hub_base, monkeypatch):
    """An older hub never heard of `?status=` and ignores an unknown query
    parameter rather than erroring, so the reply can carry any status at all.

    RT-RETRYSIFT changed what the verb DOES about it. The row used to be re-armed
    anyway and the hub answered `refused 1` — a round trip and a refusal to do
    nothing. Now the CLI keeps only the status it asked for, so `--failed` on a
    table of complete rows asks for nothing at all, and the note carries both
    numbers so the operator can see the sift happened rather than inferring it."""
    _enqueue(tmp_hub, "item-mixed")
    _settle(tmp_hub, "item-mixed", "complete")
    real_get = cli.get

    def old_hub_get(base, token, path, *args, **kwargs):
        if "status=" in path:
            return 200, [{"itemId": "item-mixed", "status": "complete"}]
        return real_get(base, token, path, *args, **kwargs)

    monkeypatch.setattr(cli, "get", old_hub_get)

    code, out = _run(tmp_hub, hub_base, "retry", "--failed")

    assert code == cli.EXIT_OK, out
    text = " ".join(out)
    assert "ignored ?status=" in text, out
    assert "kept 0 that are failed" in text, out
    assert "nothing to re-arm" in text, out
    # No POST went out at all, so there is no refusal to read.
    assert "retried" not in text, out
    assert tmp_hub.db.get_item("item-mixed")["status"] == "complete"


def test_sifting_keeps_the_rows_that_match_and_drops_the_rest(tmp_hub, pair_token,
                                                              hub_base, monkeypatch):
    """The sift must not be a veto: a mixed answer still re-arms its failed half.
    This is the shape the live hub produces — 867 rows answered, 33 kept."""
    _enqueue(tmp_hub, "item-sift-a")
    _enqueue(tmp_hub, "item-sift-b")
    _settle(tmp_hub, "item-sift-a", "failed", errorClass="not-found")
    _settle(tmp_hub, "item-sift-b", "complete")
    real_get = cli.get

    def old_hub_get(base, token, path, *args, **kwargs):
        if "status=" in path:
            return 200, [
                {"itemId": "item-sift-a", "status": "failed", "errorClass": "not-found"},
                {"itemId": "item-sift-b", "status": "complete"},
            ]
        return real_get(base, token, path, *args, **kwargs)

    monkeypatch.setattr(cli, "get", old_hub_get)

    code, out = _run(tmp_hub, hub_base, "retry", "--failed")
    text = " ".join(out)
    assert code == cli.EXIT_OK, out
    assert "kept 1 that are failed" in text, out
    assert "retried 1 row(s)" in text, out
    assert "classes: not-found x1" in text, out
    assert tmp_hub.db.get_item("item-sift-a")["status"] == "queued"
    assert tmp_hub.db.get_item("item-sift-b")["status"] == "complete"


# ------------------------------------------------- the filter underneath it


def test_the_jobs_filter_answers_only_what_it_was_asked(tmp_hub, pair_token):
    for item_id, status in (("item-x1", "failed"), ("item-x2", "failed"),
                            ("item-x3", "failed"), ("item-y1", "complete"),
                            ("item-y2", "complete")):
        _enqueue(tmp_hub, item_id)
        _settle(tmp_hub, item_id, status)

    # Control: the same route with no filter still answers the whole table.
    both = tmp_hub.client.get("/api/jobs").json()
    assert len(both) == 5, both

    failed = tmp_hub.client.get("/api/jobs?status=failed").json()
    assert {row["itemId"] for row in failed} == {"item-x1", "item-x2", "item-x3"}
    assert {row["status"] for row in failed} == {"failed"}


def test_the_page_is_taken_after_the_filter_not_before(tmp_hub, pair_token):
    """`?status=failed&limit=2` is the newest TWO FAILED rows, not the newest
    two rows that happen to be failed — the difference is whether a sweep on a
    big table ever reaches the old dead rows."""
    for item_id, status in (("item-old1", "failed"), ("item-old2", "failed"),
                            ("item-c1", "complete"), ("item-c2", "complete"),
                            ("item-new1", "failed")):
        _enqueue(tmp_hub, item_id)
        _settle(tmp_hub, item_id, status)

    page = tmp_hub.client.get("/api/jobs?status=failed&limit=2").json()

    assert len(page) == 2, page
    assert {row["status"] for row in page} == {"failed"}
    # /api/jobs answers newest-first, and these are the last two enqueued.
    assert [row["itemId"] for row in page] == ["item-new1", "item-old2"], page


def test_list_items_filters_in_sql(tmp_hub):
    """The verb's resolution step is only cheap if the database does the work."""
    for item_id, status in (("item-s1", "failed"), ("item-s2", "expired"),
                            ("item-s3", "failed")):
        _enqueue(tmp_hub, item_id)
        _settle(tmp_hub, item_id, status)

    assert [row["itemId"] for row in tmp_hub.db.list_items(status="failed")] == \
        ["item-s1", "item-s3"]
    assert [row["itemId"] for row in
            tmp_hub.db.list_items(status="expired", lean=True)] == ["item-s2"]
    # jobId still filters when a status does too — both clauses in one WHERE.
    assert [row["itemId"] for row in
            tmp_hub.db.list_items(jobId="job-item-s1", status="failed")] == ["item-s1"]
    assert tmp_hub.db.list_items(jobId="job-item-s1", status="expired") == []
