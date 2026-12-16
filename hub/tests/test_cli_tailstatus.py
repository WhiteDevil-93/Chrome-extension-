"""RT-TAILSTATUS: `hub tail` could only show the newest rows, never the newest FAILURES.

The complaint is the one the queue makes after it has been idle. `hub tail` answers
"what is happening" by printing the newest fifteen rows, and once the pool has drained
the newest fifteen are whatever was enqueued last — so the question the operator is
actually asking at 2am ("what are the newest things that went wrong?") needs a scroll
through the console or `hub retry --failed`, which sweeps every dead row instead of
showing the newest few. RT-CLIRETRY bought `/api/jobs?status=` for the retry sweep and
left it unused by every other verb; this wires it to the tail.

Shape: `hub tail [N] [status]` in either order, status validated against `ItemState`
before the round trip. The validation matters because a hub ignores an unknown query
parameter — a typo'd `?status=failes` is a 200 carrying the whole table, which is the
loudest possible way to be wrong. Same rule as `hub next`: refuse the argument rather
than guess at it.

Control rule: the route is proven to filter before the verb is allowed to claim it
filters, and the "old hub ignores the parameter" branch is asserted as a spoken
warning, not a silence.
"""

import pytest

from hub import cli


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _lines(collector):
    return [line for line in collector if line]


def _enqueue(tmp_hub, item_id, status=None, **fields):
    tmp_hub.app.state.worker_stop.set()   # a queued row with no origin walks out on its own
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    if status:
        tmp_hub.db.update_item(item_id, status=status, **fields)


def _run(tmp_hub, hub_base, *argv, out=None):
    lines = out if out is not None else []
    code = cli.run(list(argv), base=hub_base, token=tmp_hub.config["token"],
                   out=lines.append)
    return code, lines


# ---------------------------------------------------------------- control


def test_control_the_route_filters_newest_of_that_status(tmp_hub, pair_token):
    """/api/jobs?status= filters BEFORE the limit, before `hub tail` claims anything.

    The order is the whole point: `limit` first and `status` second would answer
    "the newest 2 rows, of which some are failed", which is not a page of failures.
    """
    for index in range(3):
        _enqueue(tmp_hub, f"ctl-old-{index}", status="complete")
    _enqueue(tmp_hub, "ctl-fail-new", status="failed", errorClass="hub-offline")
    _enqueue(tmp_hub, "ctl-fail-older", status="failed", errorClass="expired-url")
    _enqueue(tmp_hub, "ctl-live", status="downloading")

    answer = tmp_hub.client.get("/api/jobs?limit=2&status=failed",
                                headers={"authorization": f"Bearer {pair_token}"})
    assert answer.status_code == 200, answer.text
    ids = [row["itemId"] for row in answer.json()]
    assert ids == ["ctl-fail-older", "ctl-fail-new"], ids   # newest 2 OF that status


# ---------------------------------------------------------------- the verb


def test_tail_of_one_status_prints_only_that_status(tmp_hub, hub_base):
    _enqueue(tmp_hub, "ts-queued")
    _enqueue(tmp_hub, "ts-failed-a", status="failed", errorClass="hub-offline")
    _enqueue(tmp_hub, "ts-failed-b", status="failed", errorClass="auth-wall")
    _enqueue(tmp_hub, "ts-done", status="complete")

    code, out = _run(tmp_hub, hub_base, "tail", "failed")
    assert code == cli.EXIT_OK, out
    lines = _lines(out)
    printed = [line for line in lines if line.startswith("ts-")]
    assert [line.split()[0] for line in printed] == ["ts-failed-b", "ts-failed-a"], lines
    assert all(" failed " in f" {line} " for line in printed), printed
    # The denominator is the filtered population, not the table: this page is a
    # sample of the failures, and saying "of 4 rows" would imply a slice of everything.
    assert lines[-1].startswith("(newest 2 of 2 failed rows;"), lines[-1]


def test_the_number_and_the_status_go_in_either_order(tmp_hub, hub_base):
    """`hub tail 1 failed` and `hub tail failed 1` are the same command."""
    _enqueue(tmp_hub, "ord-a", status="failed", errorClass="hub-offline")
    _enqueue(tmp_hub, "ord-b", status="failed", errorClass="hub-offline")
    _enqueue(tmp_hub, "ord-c", status="failed", errorClass="auth-wall")

    for argv in (["tail", "1", "failed"], ["tail", "failed", "1"]):
        code, out = _run(tmp_hub, hub_base, *argv)
        assert code == cli.EXIT_OK, (argv, out)
        lines = _lines(out)
        rows = [line for line in lines if line.startswith("ord-")]
        assert len(rows) == 1, (argv, lines)
        assert rows[0].startswith("ord-c"), (argv, lines[0])   # newest first
        assert lines[-1].startswith("(newest 1 of 3 failed rows;"), (argv, lines[-1])


def test_an_unfiltered_tail_still_counts_the_table(tmp_hub, hub_base):
    """The old answer is unchanged: no status means the table denominator and the
    old footer verbatim, so every existing tail assertion still holds."""
    _enqueue(tmp_hub, "plain-a", status="failed", errorClass="hub-offline")
    _enqueue(tmp_hub, "plain-b")
    code, out = _run(tmp_hub, hub_base, "tail", "5")
    assert code == cli.EXIT_OK, out
    assert _lines(out)[-1].startswith("(newest 2 of 2 rows in the table;"), out


def test_a_status_with_no_rows_says_so_instead_of_printing_nothing(tmp_hub, hub_base):
    """An empty page is a result, and 'hop column all proven' over zero rows is a
    claim about nothing."""
    _enqueue(tmp_hub, "cancelled-row", status="cancelled")
    code, out = _run(tmp_hub, hub_base, "tail", "expired")
    assert code == cli.EXIT_OK, out
    lines = _lines(out)
    assert "tail: no expired rows in this hub" in lines, lines
    assert lines[-1].startswith("(newest 0 of 0 expired rows; no rows to stamp;"), lines[-1]


def test_a_status_that_is_not_a_state_is_refused_before_it_lies(tmp_hub, hub_base):
    """`failes` must not become the whole table, because the hub ignores what it
    does not parse — the CLI validates against ItemState instead of trusting 200."""
    code, out = _run(tmp_hub, hub_base, "tail", "failes")
    assert code == cli.EXIT_BAD_ARGS, out
    text = " ".join(out)
    assert "'failes'" in text, text
    assert "not a number or a status" in text, text
    assert "downloading" in text, text          # the valid words are named
    code, out = _run(tmp_hub, hub_base, "tail", "3", "cancelled")
    assert code == cli.EXIT_OK, out             # a real state still parses


# ---------------------------------------------------- old hub, ignored filter


def test_a_hub_that_ignores_the_filter_says_so(monkeypatch, capsys):
    """An unknown query parameter is ignored, not refused, so the only proof is the
    reply: a row of another status means the hub predates the filter."""
    answers = {
        "/api/jobs?limit=15&status=failed": (200, [
            {"itemId": "old-a", "status": "complete"},
            {"itemId": "old-b", "status": "queued"},
        ]),
        "/api/summary": (200, {"total": 2, "statusCounts": {"failed": 0}}),
    }
    monkeypatch.setattr(cli, "get",
                        lambda base, token, path, **kw: answers.get(path, (404, {})))
    lines = []
    code = cli.verb_tail("http://127.0.0.1:1", "tok", lines.append, status="failed")
    assert code == cli.EXIT_OK, lines
    text = "\n".join(lines)
    assert "it ignored ?status=" in text, text
    # The denominator reverts to the table, because that is the population that answered.
    assert "of 2 rows in the table" in text, text
    assert "0 failed rows" not in text, text
