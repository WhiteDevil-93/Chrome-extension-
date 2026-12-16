"""RT-LANECOUNT — the ledger counts charges, the trail counts tries.

`lane_outcomes.ok/fail` are CHARGE counters, and since RT-LANEBLAME a death the
hop or the hub caused is stamped but not charged (`counts_fail=False`, because a
dead exit "says nothing about the lane that noticed it"). The consequence was
never printed: measured 2026-12-16 on the live table, 10 of the 49 ledger pairs
read `0ok/0fail` with `status='unavailable'`, and joining those pairs to
`attempts` on host AND lane finds **39 tries for those exact pairs** — 38
`hub-offline`, 1 `proxy-down`, every one `failed`. `justthegays.tv/Lane3Advanced`
carries 15 of them. `hub lanes` printed "0ok/0fail/unavailable" and an operator
read "never tried" about the busiest lane on the host.

Control first: a host with a ledger row and no trail must print no bracket, so
the bracket is proven to be a fact about the trail and not decoration the verb
adds whenever it can.
"""

from hub import cli


def _enqueue(tmp_hub, item_id, url):
    tmp_hub.app.state.worker_stop.set()
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": url}]})
    assert r.status_code == 200, r.text


def _try(tmp_hub, item_id, *, lane="advanced", outcome="failed",
         error_class="hub-offline",
         attempt=1, ms=1000, bytes_done=1000, finished_at=1.0):
    tmp_hub.db.record_attempt(item_id, attempt=attempt, lane=lane,
                              outcome=outcome, errorClass=error_class,
                              ms=ms, bytesDone=bytes_done, finishedAt=finished_at)


# ------------------------------------------------------------------ the read


def test_control_a_lane_with_no_trail_answers_empty(tmp_hub):
    """No attempts, no invented tries — and the read must not create anything."""
    _enqueue(tmp_hub, "trail-a", "https://none.test/a.mp4")

    assert tmp_hub.db.lane_trail("none.test") == {}
    assert tmp_hub.db.lane_outcomes("none.test") == {}


def test_lane_trail_counts_per_lane_and_names_the_error_class(tmp_hub):
    """Two deaths the hop caused and one delivery, per lane, with the class
    census that the ledger counter throws away."""
    _enqueue(tmp_hub, "trail-b1", "https://two.test/a.mp4")
    _enqueue(tmp_hub, "trail-b2", "https://two.test/b.mp4")
    _try(tmp_hub, "trail-b1", lane="advanced", finished_at=1.0)
    _try(tmp_hub, "trail-b2", lane="advanced", finished_at=2.0)
    _try(tmp_hub, "trail-b1", lane="server-safe", outcome="complete",
         error_class=None, attempt=2, finished_at=3.0)

    assert tmp_hub.db.lane_trail("two.test") == {
        "Lane3Advanced": {"tries": 2, "ok": 0, "dead": 2,
                          "classes": {"hub-offline": 2}},
        "Lane2Direct": {"tries": 1, "ok": 1, "dead": 0, "classes": {}},
    }


def test_lane_trail_reads_the_row_dialect_and_keys_by_class(tmp_hub):
    """attempts.lane speaks the row's dialect ("widepipe"), lane_outcomes.lane
    speaks the worker's ("Lane3Widepipe"). One answer, one key, or every caller
    needs the translation table this repo already had to write twice."""
    _enqueue(tmp_hub, "trail-c", "https://one.test/a.mp4")
    _try(tmp_hub, "trail-c", lane="widepipe")

    trail = tmp_hub.db.lane_trail("one.test")

    assert list(trail) == ["Lane3Widepipe"], trail
    assert trail["Lane3Widepipe"]["tries"] == 1


def test_lane_trail_sees_one_host_and_not_the_table(tmp_hub):
    """The join is per host: without the filter a caller would read the busiest
    host's deaths as this host's."""
    _enqueue(tmp_hub, "trail-d1", "https://mine.test/a.mp4")
    _enqueue(tmp_hub, "trail-d2", "https://theirs.test/b.mp4")
    for n in range(3):
        _try(tmp_hub, "trail-d1", attempt=n + 1, finished_at=1.0 + n)
    _try(tmp_hub, "trail-d2", finished_at=5.0)

    assert tmp_hub.db.lane_trail("mine.test")["Lane3Advanced"]["tries"] == 3
    assert tmp_hub.db.lane_trail("theirs.test")["Lane3Advanced"]["tries"] == 1
    assert tmp_hub.db.lane_trail("nobody.test") == {}


# -------------------------------------------------------------------- the route


def test_lane_stats_carries_the_trail_beside_the_ledger(tmp_hub):
    """Both facts, one request, neither folded into the dispatcher's shape."""
    _enqueue(tmp_hub, "trail-e", "https://route.test/a.mp4")
    _try(tmp_hub, "trail-e", lane="advanced")
    tmp_hub.db.note_lane_outcome("route.test", "Lane3Advanced", False,
                                 "unavailable", counts_fail=False)

    body = tmp_hub.client.get("/lane-stats?host=route.test").json()

    assert body["lanes"]["Lane3Advanced"]["ok"] == 0
    assert body["lanes"]["Lane3Advanced"]["fail"] == 0
    assert body["trail"] == {"Lane3Advanced": {
        "tries": 1, "ok": 0, "dead": 1, "classes": {"hub-offline": 1}}}


def test_lane_stats_answers_an_empty_trail_for_an_unknown_host(tmp_hub):
    body = tmp_hub.client.get("/lane-stats?host=never.tried").json()
    assert body["trail"] == {}
    assert body["lanes"] == {}


# ----------------------------------------------------------------------- the CLI


def test_a_lane_that_was_never_charged_prints_its_tries(tmp_hub):
    """The measured case, in miniature: two hop deaths charge nobody, so the
    ledger is empty of counters and the trail is not empty at all."""
    _enqueue(tmp_hub, "trail-f", "https://busy.test/a.mp4")
    # attempt must vary: attempts are keyed (itemId, attempt, lane) and a re-run
    # of the same key replaces its own row rather than accreting.
    for n in (1, 2):
        _try(tmp_hub, "trail-f", lane="advanced", attempt=n, finished_at=float(n))
    for _ in range(2):
        tmp_hub.db.note_lane_outcome("busy.test", "Lane3Advanced", False,
                                     "unavailable", counts_fail=False)

    out = []
    code = cli.run(["lanes", "busy.test"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)

    assert code == cli.EXIT_OK
    line = " ".join(out)
    assert "0ok/0fail/unavailable" in line, line
    assert "(2 tried - none charged)" in line, line


def test_a_charged_lane_prints_no_bracket(tmp_hub):
    """The bracket is for the empty-counter case only. A lane sitting at three
    charged fails is already visibly busy and the line has a width budget."""
    _enqueue(tmp_hub, "trail-g", "https://charged.test/a.mp4")
    for n in (1.0, 2.0, 3.0):
        _try(tmp_hub, "trail-g", lane="advanced", attempt=int(n), finished_at=n)
    for _ in range(3):
        tmp_hub.db.note_lane_outcome("charged.test", "Lane3Advanced", False,
                                     "internal")

    out = []
    cli.run(["lanes", "charged.test"], base=f"http://127.0.0.1:{tmp_hub.port}",
            token=tmp_hub.config["token"], out=out.append)

    line = " ".join(out)
    assert "3fail" in line, line
    assert "none charged" not in line, line


def test_a_host_with_a_ledger_row_and_no_trail_prints_no_bracket(tmp_hub):
    """Falsifier's twin: with the trail gone the verb must print exactly what it
    printed before this change, not an empty bracket."""
    tmp_hub.db.note_lane_outcome("bare.test", "Lane3Advanced", False,
                                 "unavailable", counts_fail=False)

    out = []
    cli.run(["lanes", "bare.test"], base=f"http://127.0.0.1:{tmp_hub.port}",
            token=tmp_hub.config["token"], out=out.append)

    line = " ".join(out)
    assert "0ok/0fail/unavailable" in line, line
    assert "tried" not in line, line
