"""RT-EXPIREWHERE: did the queue kill any of the dead links, or did the pull?

A minted link lives for minutes, and the worker-pool width decides how much of
that life the queue eats, so the width argument turns on one fact: do links die
while waiting, or after they are claimed? `_max_workers_from_env` (hub/app.py)
says waiting. The live table says otherwise — **33 of 33** expired rows carry
`startedAt`, 0 died queued — but that was only ever in a notebook, so the hub
now says it out loud and `hub status` prints it next to the waiting line that
mentions the pool in the first place.

`startedAt` is stamped by the pump, and 0 of the 48 rows created since the
running process started are missing it, so a null here means "never started" and
not "the writer missed it".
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


def test_control_the_summary_carries_an_empty_expiry_split(tmp_hub):
    """Control first: nothing has died, and the shape exists anyway."""
    expiry = tmp_hub.db.expiry_where()
    assert expiry == {"expired": 0, "afterStart": 0, "whileQueued": 0,
                      "dead": 0, "filedElsewhere": 0, "unwitnessed": 0}, expiry
    body = tmp_hub.client.get("/api/summary").json()
    assert body.get("expiry") == expiry, body


def test_a_link_that_died_mid_pull_is_counted_after_start(tmp_hub):
    _enqueue(tmp_hub, "exp-started")
    tmp_hub.db.update_item("exp-started", status="expired",
                           startedAt="2026-12-16T02:00:00Z",
                           errorClass="expired-url", errorCode="http-410")
    assert tmp_hub.db.expiry_where() == {
        "expired": 1, "afterStart": 1, "whileQueued": 0,
        # RT-DEADTOLL: startedAt is stamped, so this death is witnessed; and the
        # cause population equals the status bucket because nothing was filed else.
        "dead": 1, "filedElsewhere": 0, "unwitnessed": 0}


def test_a_link_that_died_before_anyone_claimed_it_is_counted_queued(tmp_hub):
    _enqueue(tmp_hub, "exp-queued")
    tmp_hub.db.update_item("exp-queued", status="expired",
                           errorClass="expired-url", errorCode="http-410")
    assert tmp_hub.db.expiry_where() == {
        "expired": 1, "afterStart": 0, "whileQueued": 1,
        # No startedAt and no durationMs: the row says it was queued, but cannot
        # witness that nobody ran it, so both numbers print. See RT-DEADTOLL.
        "dead": 1, "filedElsewhere": 0, "unwitnessed": 1}


def test_both_ways_of_dying_are_counted_separately(tmp_hub):
    for index in range(3):
        _enqueue(tmp_hub, f"exp-mix-{index}")
    tmp_hub.db.update_item("exp-mix-0", status="expired",
                           startedAt="2026-12-16T02:00:00Z")
    tmp_hub.db.update_item("exp-mix-1", status="expired",
                           startedAt="2026-12-16T02:01:00Z")
    tmp_hub.db.update_item("exp-mix-2", status="expired")
    assert tmp_hub.db.expiry_where() == {
        "expired": 3, "afterStart": 2, "whileQueued": 1,
        "dead": 3, "filedElsewhere": 0, "unwitnessed": 1}


def test_only_expired_rows_are_counted(tmp_hub):
    """A failed row is not a dead link and must not enter the tally."""
    _enqueue(tmp_hub, "exp-failed")
    tmp_hub.db.update_item("exp-failed", status="failed",
                           startedAt="2026-12-16T02:00:00Z")
    assert tmp_hub.db.expiry_where()["expired"] == 0, tmp_hub.db.expiry_where()


def test_the_status_line_says_a_wider_pool_would_not_help(tmp_hub):
    _enqueue(tmp_hub, "exp-line")
    tmp_hub.db.update_item("exp-line", status="expired",
                           startedAt="2026-12-16T02:00:00Z")
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    joined = "\n".join(out)
    assert code == cli.EXIT_OK, joined
    assert "1 dead link(s): 1 died after the pull started, 0 while still queued" in joined, joined
    assert "a wider pool would not have saved them" in joined, joined


def test_the_suffix_is_withdrawn_when_the_queue_did_kill_one(tmp_hub):
    """Waiting caught one of them, so the pool stops getting a clean bill."""
    _enqueue(tmp_hub, "exp-line-a")
    _enqueue(tmp_hub, "exp-line-b")
    tmp_hub.db.update_item("exp-line-a", status="expired",
                           startedAt="2026-12-16T02:00:00Z")
    tmp_hub.db.update_item("exp-line-b", status="expired")
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    joined = "\n".join(out)
    assert code == cli.EXIT_OK, joined
    assert "1 died after the pull started, 1 while still queued" in joined, joined
    assert "a wider pool would not have saved them" not in joined, joined


def test_a_hub_with_nothing_expired_prints_no_expiry_line(tmp_hub):
    _enqueue(tmp_hub, "exp-none")
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert not any(line.startswith("expiry") for line in out), out


def test_an_older_hub_without_the_split_gets_no_line(tmp_hub, monkeypatch):
    """Back-compat: no measurement, no sentence about it."""
    _enqueue(tmp_hub, "exp-old")
    tmp_hub.db.update_item("exp-old", status="expired",
                           startedAt="2026-12-16T02:00:00Z")
    real_get = cli.get

    def without_expiry(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict) and "expiry" in body:
            body = {key: value for key, value in body.items() if key != "expiry"}
        return status, body

    monkeypatch.setattr(cli, "get", without_expiry)
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert not any(line.startswith("expiry") for line in out), out
