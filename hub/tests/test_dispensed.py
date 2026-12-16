"""RT-DISPENSED: `at browser 0` has never once been a measurement on this hub.

`to present` and `at browser` are not two more meters beside `backlog` — they are
a split of the queued rows (`presentedAt IS NULL` versus not, hub/db.py
queue_summary), so `toPresent + atBrowser == queued`. Until something actually
calls `POST /next` the split is degenerate: every queued URL is unpresented, `to
present` repeats `backlog`, and `at browser 0` reads as "the browser is free" when
the truth is "no browser has ever asked".

Measured on the live table: **1 row in 650** has ever carried `presentedAt`, and
that one (`item-8e8a3a80-…`, created 2026-12-14T21:06:24Z, presented
21:08:05Z) has since gone terminal, so it is not even in the queued set any more.
`console.js:1057` already recorded the cause — "/next answered since RT-PRESENT
with exactly zero callers" — and the RT-DISPENSE button that was supposed to fix
it lives in a console the operator has not reloaded since Dec 12.

The line now prints the triple only when the split is real; otherwise it names the
empty side and the lever (`hub next`).
"""

from __future__ import annotations

from hub import cli


def _enqueue(tmp_hub, *item_ids):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_ids[0]}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}
                  for item_id in item_ids]})
    assert response.status_code == 200, response.text


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _status(tmp_hub):
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    return out


def _backlog_line(out):
    hits = [line for line in out if line.startswith("backlog")]
    assert len(hits) == 1, out
    return hits[0]


def test_control_the_split_is_a_partition_of_queued(tmp_hub):
    """Control first: the summary really does split queued, not add meters."""
    _enqueue(tmp_hub, "dsp-a", "dsp-b", "dsp-c")
    body = tmp_hub.client.get("/api/summary").json()
    queued = body["statusCounts"]["queued"]
    assert body["toPresent"] + body["atBrowser"] == queued, body
    assert body["toPresent"] == queued and body["atBrowser"] == 0, body
    assert body["activeBacklog"] == queued, body


def test_an_undispensed_queue_stops_repeating_itself(tmp_hub):
    _enqueue(tmp_hub, "dsp-flat-a", "dsp-flat-b")
    line = _backlog_line(_status(tmp_hub))
    assert "none of it handed to a browser yet" in line, line
    assert "hub next" in line, line
    assert "to present" not in line, line


def test_the_triple_returns_as_soon_as_the_dispense_runs(tmp_hub):
    _enqueue(tmp_hub, "dsp-live-a", "dsp-live-b", "dsp-live-c")
    reply = tmp_hub.client.post("/next", json={"limit": 1}).json()
    assert reply["marked"] == 1, reply
    line = _backlog_line(_status(tmp_hub))
    assert "to present 2  at browser 1" in line, line
    assert "handed to a browser yet" not in line, line


def test_work_in_flight_without_a_queue_says_so(tmp_hub):
    """A downloading URL is not waiting on a browser, so the split is not flat."""
    _enqueue(tmp_hub, "dsp-flight")
    tmp_hub.db.update_item("dsp-flight", status="downloading")
    line = _backlog_line(_status(tmp_hub))
    assert "to present 0  at browser 0" in line, line
    assert "handed to a browser yet" not in line, line


def test_an_empty_table_gets_an_all_clear(tmp_hub):
    line = _backlog_line(_status(tmp_hub))
    assert line == "backlog 0  nothing queued, nothing in flight", line


def test_a_hub_with_no_dispense_at_all_keeps_the_old_line(tmp_hub, monkeypatch):
    """Back-compat: an old summary reports neither half of the split."""
    _enqueue(tmp_hub, "dsp-old")
    real_get = cli.get

    def without_split(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict):
            body = {key: value for key, value in body.items()
                    if key not in ("toPresent", "atBrowser")}
        return status, body

    monkeypatch.setattr(cli, "get", without_split)
    line = _backlog_line(_status(tmp_hub))
    assert line == "backlog 1  to present ?  at browser ?", line
