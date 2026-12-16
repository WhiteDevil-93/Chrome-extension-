"""RT-THRUHIST — what each host actually delivered, from the rows already timed.

telemetry.throughput_mbps is a five-second in-memory deque (telemetry.py:60,65,69)
fed by one caller (jobs.py:174 — chunk-sized, no host attached), so the hub could
name its current rate and nothing about a host's past rate, and the window died on
restart. The inputs were already on the row: V19 writes bytesDone and durationMs as
RUN time. The catch is coverage, measured 2026-12-16 on the live table at 114 timed
rows of 650, so every arm here asserts the denominator beside the number.

Control rule: the first arm is a table nobody timed yet, which must answer with
zeroes and a NULL rate rather than a median invented from nothing.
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
