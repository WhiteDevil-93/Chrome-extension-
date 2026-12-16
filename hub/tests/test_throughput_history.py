"""RT-THRUHIST — what each host actually delivered, from the rows already timed.

telemetry.throughput_mbps is a five-second in-memory deque (telemetry.py:60,65,69)
fed by one caller (jobs.py:174 — chunk-sized, no host attached), so the hub could
name its current rate and nothing about a host's past rate, and the window died on
restart. The inputs were already on the row: V19 writes bytesDone and durationMs as
RUN time. The catch is coverage, measured 2026-12-16 on the live table at 114 timed
rows of 650, so every arm here asserts the denominator beside the number.

Control rule: the first arm is a table nobody timed yet, which must answer with
zeroes and a NULL rate rather than a median invented from nothing.

RT-THRUALL extends the same verb with the second sample the table cannot hold.
Teardown zeroes `bytesDone` on a row that did not land, so an items-only rate is
the rate of the winners — measured 2026-12-16 on the live table: 43 of 261
cdn.gff.network rows are timed at 1.501 Mbps, while its 219 tries give 1.362
with a 0.598 floor, and cluster.aaaconnect.info answers `None` from the table
and 0.001 Mbps from its own trail.
"""

import pytest

from hub import cli

MB = 1_000_000


def _enqueue(tmp_hub, item_id, url):
    tmp_hub.app.state.worker_stop.set()
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": url}]})
    assert r.status_code == 200, r.text


def _timed(tmp_hub, item_id, bytes_done, duration_ms, updated_at):
    """Stamp the two inputs and pin the order, because updated_at otherwise
    carries whatever wall clock the fixture happened to run on."""
    tmp_hub.db.update_item(item_id, bytesDone=bytes_done, durationMs=duration_ms)
    tmp_hub.db.conn.execute("UPDATE items SET updated_at = ? WHERE itemId = ?",
                            (updated_at, item_id))
    tmp_hub.db.conn.commit()


def test_control_a_table_with_no_clock_answers_zeroes_not_a_lie(tmp_hub):
    _enqueue(tmp_hub, "thru-a", "https://cdn.test/a.mp4")
    _enqueue(tmp_hub, "thru-b", "https://cdn.test/b.mp4")

    answer = tmp_hub.db.host_throughput()

    assert answer["windowRows"] == 2
    assert answer["timedRows"] == 0
    assert len(answer["hosts"]) == 1
    entry = answer["hosts"][0]
    assert entry["host"] == "cdn.test"
    assert (entry["pulls"], entry["timed"], entry["mbps"]) == (2, 0, None)


def test_a_timed_pull_reports_megabits(tmp_hub):
    """One megabyte in one second is 8 Mbps, exactly, so the arithmetic is
    pinned rather than plausible."""
    _enqueue(tmp_hub, "thru-1mb", "https://cdn.test/v.mp4")
    _timed(tmp_hub, "thru-1mb", MB, 1000, "2026-12-16T00:00:00Z")

    entry = tmp_hub.db.host_throughput()["hosts"][0]

    assert (entry["pulls"], entry["timed"], entry["bytes"]) == (1, 1, MB)
    assert entry["mbps"] == 8.0
    assert entry["mbpsLow"] == 8.0 and entry["mbpsHigh"] == 8.0


def test_the_median_survives_one_bad_retry(tmp_hub):
    """8, 16 and 80 Mbps on one host: the mean is 34.67 and would credit the
    host with a speed it did not hold on either of its two good pulls."""
    for item_id, duration in (("thru-m1", 1000), ("thru-m2", 500), ("thru-m3", 100)):
        _enqueue(tmp_hub, item_id, f"https://cdn.test/{item_id}.mp4")
        _timed(tmp_hub, item_id, MB, duration, f"2026-12-16T00:0{item_id[-1]}:00Z")

    entry = tmp_hub.db.host_throughput()["hosts"][0]

    assert entry["timed"] == 3
    assert entry["mbps"] == 16.0
    assert entry["mbpsLow"] == 8.0
    assert entry["mbpsHigh"] == 80.0


def test_a_host_filter_narrows_the_list_not_the_window(tmp_hub):
    _enqueue(tmp_hub, "thru-f1", "https://one.test/a.mp4")
    _timed(tmp_hub, "thru-f1", MB, 1000, "2026-12-16T00:00:00Z")
    _enqueue(tmp_hub, "thru-f2", "https://two.test/b.mp4")
    _timed(tmp_hub, "thru-f2", MB, 500, "2026-12-16T00:00:00Z")

    whole = tmp_hub.db.host_throughput()
    one = tmp_hub.db.host_throughput(host="one.test")

    assert len(whole["hosts"]) == 2
    assert whole["filtered"] is False
    assert [entry["host"] for entry in one["hosts"]] == ["one.test"]
    assert one["filtered"] is True
    # The denominator stays window-wide, or a filtered line would read as if the
    # host were the only thing the hub has ever pulled.
    assert one["windowRows"] == 2 and one["timedRows"] == 2


def test_only_the_newest_pulls_per_host_are_sampled(tmp_hub):
    """rows_per_host caps the RATE sample, not the counts: newest-first, so a
    host that got slower recently is not averaged back to its old speed by four
    year-old pulls."""
    rows = [("thru-n1", 1000, "2026-12-16T00:00:00Z"),    # 8 Mbps, oldest
            ("thru-n2", 100, "2026-12-16T00:00:01Z"),     # 80 Mbps
            ("thru-n3", 500, "2026-12-16T00:00:02Z"),     # 16 Mbps, newest
            ("thru-n4", 25, "2026-12-16T00:00:03Z")]      # 320 Mbps, newest
    for item_id, duration, updated_at in rows:
        _enqueue(tmp_hub, item_id, f"https://cdn.test/{item_id}.mp4")
        _timed(tmp_hub, item_id, MB, duration, updated_at)

    all_four = tmp_hub.db.host_throughput(rows_per_host=20)
    capped = tmp_hub.db.host_throughput(rows_per_host=2)

    # Distinct on purpose: if both medians landed on the same number the arm
    # would not prove the cap does anything.
    assert all_four["hosts"][0]["timed"] == 4
    assert capped["hosts"][0]["timed"] == 4
    assert all_four["hosts"][0]["mbps"] == 48.0           # median of 8,16,80,320
    assert capped["hosts"][0]["mbps"] == 168.0            # median of the newest two, 16,320
    assert capped["hosts"][0]["mbpsLow"] == 16.0
    assert capped["hosts"][0]["mbpsHigh"] == 320.0


def test_the_route_answers_and_refuses_a_bad_limit(tmp_hub, pair_token):
    _enqueue(tmp_hub, "thru-r1", "https://cdn.test/a.mp4")
    _timed(tmp_hub, "thru-r1", MB, 250, "2026-12-16T00:00:00Z")

    ok = tmp_hub.client.get("/api/throughput?limit=4&window=50")
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert {"hosts", "window", "windowRows", "timedRows", "filtered"} <= set(body)
    assert body["window"] == 50 and body["hosts"][0]["mbps"] == 32.0

    # The error convention is error = class, code = detail.
    text = tmp_hub.client.get("/api/throughput?limit=x")
    assert text.status_code == 400, text.text
    assert text.json().get("error") == "bad-request"
    zero = tmp_hub.client.get("/api/throughput?window=0")
    assert zero.status_code == 400, zero.text
    assert zero.json().get("error") == "bad-request"


def test_hub_throughput_prints_the_denominator_then_a_line_per_host(tmp_hub, pair_token):
    _enqueue(tmp_hub, "thru-c1", "https://cdn.test/a.mp4")
    _timed(tmp_hub, "thru-c1", MB, 1000, "2026-12-16T00:00:00Z")

    out = []
    code = cli.run(["throughput"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)

    assert code == cli.EXIT_OK
    joined = "\n".join(out)
    assert "1 of 1 row(s) in the window carry a duration" in joined, joined
    assert "cdn.test" in joined and "1 pull(s)" in joined, joined
    assert "8.0 Mbps median" in joined, joined


def test_hub_throughput_names_a_hub_without_the_route(tmp_hub, pair_token, monkeypatch):
    """Measured, not assumed: this hub answers an unknown GET with 405, so the
    verb must not report a rate it never received."""
    def fake_get(base, token, path):
        # The verb sends its own query string, so match the path, not the URL.
        return (405, {"error": "unknown"}) if str(path).startswith(
            "/api/throughput") else (0, {})

    monkeypatch.setattr(cli, "get", fake_get)

    out = []
    code = cli.verb_throughput("http://127.0.0.1:1", "tok", out.append, [])

    assert code == cli.EXIT_NO_HUB
    assert any("/api/throughput" in line and "restart" in line for line in out), out


# --------------------------------------------------------------------------
# RT-THRUALL — the landed rate and the per-try rate are different samples.
#
# Measured 2026-12-16 on the live table: of the 84 items rows carrying both
# bytesDone and durationMs, 84 are status 'complete' — teardown zeroes the
# bytes of a row that did not land, so the rate above is the rate of the
# winners — while attempts holds 114 rows with bytes and ms, 28 of them
# 'failed'. cdn.gff.network measures 1.29 Mbps on landed rows and 1.116 Mbps
# with its dead tries counted, floor 0.038. These arms pin that gap instead
# of letting it be averaged away.

def _try(tmp_hub, item_id, *, bytes_done, ms, finished_at, attempt=1,
         outcome="failed"):
    """One try in the trail. `finishedAt` is pinned for the same reason
    `updated_at` is: attempts are read newest-first and the fixture clock
    otherwise decides which try survives the window."""
    tmp_hub.db.record_attempt(item_id, attempt=attempt, lane="server-safe",
                              outcome=outcome, ms=ms, bytesDone=bytes_done,
                              finishedAt=finished_at)


def test_a_dead_try_has_no_rate_in_the_table_but_has_one_in_the_trail(tmp_hub):
    """The failure the numbers were hiding: a pull that died mid-flight lands
    no row, so it is invisible to `mbps` and visible to `tryMbps`, and the two
    must not be merged into one figure."""
    _enqueue(tmp_hub, "thru-win", "https://cdn.test/win.mp4")
    _timed(tmp_hub, "thru-win", MB, 1000, "2026-12-16T00:00:01Z")     # 8 Mbps
    _enqueue(tmp_hub, "thru-died", "https://cdn.test/died.mp4")
    # What teardown leaves behind: the clock ran, the bytes went back to zero.
    _timed(tmp_hub, "thru-died", 0, 4000, "2026-12-16T00:00:00Z")
    # What the trail kept: the same try moved a megabit in that time.
    _try(tmp_hub, "thru-died", bytes_done=MB, ms=4000, finished_at=100.0)
    _try(tmp_hub, "thru-win", bytes_done=MB, ms=1000, finished_at=99.0,
         outcome="complete")

    entry = tmp_hub.db.host_throughput()["hosts"][0]

    assert (entry["timed"], entry["mbps"]) == (1, 8.0)      # winners only
    assert (entry["timedTries"], entry["tries"]) == (2, 2)  # the dead one too
    assert entry["tryMbps"] == 5.0                          # median of 8 and 2
    assert entry["tryMbpsLow"] == 2.0                       # the floor the table cannot see
    assert entry["mbps"] != entry["tryMbps"]


def test_a_host_that_never_landed_still_gets_a_rate_from_its_trail(tmp_hub):
    """The control for the arm above: this host has NO timed row at all, so the
    old answer was `None` and the operator read that as "no data"."""
    _enqueue(tmp_hub, "thru-lost", "https://dies.test/a.mp4")
    _timed(tmp_hub, "thru-lost", 0, 1000, "2026-12-16T00:00:00Z")
    _try(tmp_hub, "thru-lost", bytes_done=MB, ms=1000, finished_at=50.0)

    entry = tmp_hub.db.host_throughput()["hosts"][0]

    assert (entry["host"], entry["pulls"], entry["timed"], entry["mbps"]) == (
        "dies.test", 1, 0, None)
    assert (entry["tries"], entry["timedTries"]) == (1, 1)
    assert entry["tryMbps"] == 8.0 and entry["tryMbpsLow"] == 8.0


def test_the_trail_can_name_a_host_the_items_window_lost(tmp_hub):
    """A pruned or scrolled-out row must not make its host read as untried:
    window=1 keeps only B's row and only A's newest try, and A has no row left
    in that window — its bytes are zero, so it ranks last and still appears."""
    _enqueue(tmp_hub, "thru-keep", "https://b.test/new.mp4")
    _timed(tmp_hub, "thru-keep", 10 * MB, 1000, "2026-12-16T00:00:01Z")   # 80
    _try(tmp_hub, "thru-keep", bytes_done=10 * MB, ms=1000, finished_at=5.0,
         outcome="complete")
    _enqueue(tmp_hub, "thru-gone", "https://a.test/old.mp4")
    _timed(tmp_hub, "thru-gone", MB, 1000, "2026-12-16T00:00:00Z")        # 8
    _try(tmp_hub, "thru-gone", bytes_done=MB, ms=1000, finished_at=9.0)

    answer = tmp_hub.db.host_throughput(window=1)

    assert [entry["host"] for entry in answer["hosts"]] == ["b.test", "a.test"]
    assert answer["windowRows"] == 1 and answer["tryRows"] == 1
    gone = answer["hosts"][1]
    assert (gone["pulls"], gone["bytes"], gone["mbps"]) == (0, 0, None)
    assert (gone["tries"], gone["tryMbps"]) == (1, 8.0)


def test_the_trail_denominators_are_reported_beside_the_rows(tmp_hub, pair_token):
    """Both sample sizes come off the wire, or a 2-of-2 trail reads as the
    whole table the way the 114-of-650 subset used to."""
    _enqueue(tmp_hub, "thru-api", "https://cdn.test/a.mp4")
    _timed(tmp_hub, "thru-api", MB, 500, "2026-12-16T00:00:00Z")
    _try(tmp_hub, "thru-api", bytes_done=MB, ms=500, finished_at=1.0,
         outcome="complete")
    _try(tmp_hub, "thru-api", attempt=2, bytes_done=MB, ms=5000, finished_at=2.0)

    body = tmp_hub.client.get("/api/throughput?window=50&limit=4").json()

    assert (body["windowRows"], body["timedRows"]) == (1, 1)
    assert (body["tryRows"], body["timedTryRows"]) == (2, 2)
    entry = body["hosts"][0]
    assert {"tries", "timedTries", "tryMbps", "tryMbpsLow", "tryMbpsHigh"} <= set(entry)
    assert entry["timedTries"] == 2 and entry["mbps"] == 16.0
    # median of 16 and 1.6 = 8.8: the dead try moves the per-try number down,
    # which is the entire point, and the landed number stays 16.
    assert entry["tryMbps"] == 8.8 and entry["tryMbpsLow"] == 1.6


def test_hub_throughput_prints_the_trail_line_and_a_per_try_rate(tmp_hub, pair_token):
    _enqueue(tmp_hub, "thru-cli", "https://cdn.test/a.mp4")
    _timed(tmp_hub, "thru-cli", MB, 1000, "2026-12-16T00:00:00Z")
    _try(tmp_hub, "thru-cli", bytes_done=MB, ms=1000, finished_at=1.0,
         outcome="complete")

    out = []
    code = cli.run(["throughput"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)

    assert code == cli.EXIT_OK
    joined = "\n".join(out)
    assert "tried       1 of 1 attempt(s) moved bytes" in joined, joined
    assert "Mbps per try" in joined and "1 try(s)" in joined, joined


def test_hub_throughput_says_so_when_the_trail_is_empty(tmp_hub, pair_token):
    """A hub that has not finished a try since the attempts table existed must
    not print a header that implies it has."""
    _enqueue(tmp_hub, "thru-bare", "https://cdn.test/a.mp4")
    _timed(tmp_hub, "thru-bare", MB, 1000, "2026-12-16T00:00:00Z")

    out = []
    code = cli.run(["throughput"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)

    assert code == cli.EXIT_OK
    joined = "\n".join(out)
    assert "no attempt rows yet" in joined, joined
    assert "Mbps per try" not in joined, joined
