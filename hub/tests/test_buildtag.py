"""RT-BUILDTAG: is this count about the build I am running, or history?

On 2026-12-16 three separate counts on `hub status` read as live defects and were
none: `startedAt` missing on 544 of 645 rows, `route` missing on 471 rows carrying
17.5 GB, and seven `hub-offline/http-410` rows. Each was true only of rows written
before the current build booted — 0 of the 48 rows created since boot lacked
`startedAt`, 0 of the last 50 lacked `route`, and all seven 410s were stamped
between 2026-12-14T21:40:19Z and 21:46:59Z. The screen gave no denominator, so
there was no way to see that from the screen; three slices nearly got built on
history.

`queue_summary(since=BOOT_AT)` now returns the boot instant and how many rows this
process actually wrote, and `hub status` prints it as the first line of the summary
block. `created_at` and `BOOT_AT` are both `%Y-%m-%dT%H:%M:%SZ` UTC
(`protocol.utc_now_iso`, hub/app.py BOOT_AT), so the filter is a string comparison
that only holds while both sides keep that shape.
"""

from __future__ import annotations

import re

from hub import cli


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _backdate(tmp_hub, item_id, stamp):
    """Rows predating the build can only arrive by time travel in a test."""
    tmp_hub.db.conn.execute("UPDATE items SET created_at = ? WHERE itemId = ?",
                            (stamp, item_id))
    tmp_hub.db.conn.commit()


def test_control_the_boot_tag_survives_to_the_summary(tmp_hub):
    """Control first: an empty table still reports a boot instant and zero rows."""
    body = tmp_hub.client.get("/api/summary").json()
    assert body.get("total") == 0, body
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ",
                        body.get("bootAt") or ""), body
    assert body.get("rowsSinceBoot") == 0, body


def test_every_row_this_process_wrote_is_counted_since_boot(tmp_hub):
    _enqueue(tmp_hub, "bt-mine")
    body = tmp_hub.client.get("/api/summary").json()
    assert body.get("total") == 1, body
    assert body.get("rowsSinceBoot") == 1, body


def test_a_row_written_before_the_boot_is_excluded(tmp_hub):
    _enqueue(tmp_hub, "bt-old")
    _enqueue(tmp_hub, "bt-new")
    _backdate(tmp_hub, "bt-old", "2026-12-14T21:40:19Z")
    body = tmp_hub.client.get("/api/summary").json()
    assert body.get("total") == 2, body
    assert body.get("rowsSinceBoot") == 1, body


def test_a_boot_in_the_future_counts_nothing(tmp_hub):
    """The comparison direction: nothing was written after a boot that has not happened."""
    _enqueue(tmp_hub, "bt-future")
    summary = tmp_hub.db.queue_summary(since="2999-01-01T00:00:00Z")
    assert summary["total"] == 1, summary
    assert summary["bootAt"] == "2999-01-01T00:00:00Z", summary
    assert summary["rowsSinceBoot"] == 0, summary


def test_no_boot_means_no_denominator_rather_than_a_zero(tmp_hub):
    _enqueue(tmp_hub, "bt-plain")
    summary = tmp_hub.db.queue_summary()
    assert summary["total"] == 1, summary
    assert summary["bootAt"] is None, summary
    assert summary["rowsSinceBoot"] is None, summary


def test_the_status_line_places_every_other_count(tmp_hub):
    _enqueue(tmp_hub, "bt-line-new")
    _enqueue(tmp_hub, "bt-line-old")
    _backdate(tmp_hub, "bt-line-old", "2026-12-14T21:40:19Z")
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    joined = "\n".join(out)
    assert code == cli.EXIT_OK, joined
    assert "this build wrote 1 of 2 row(s); 1 predate it" in joined, joined


def test_the_line_prints_even_on_an_empty_table(tmp_hub):
    """Zero rows is a real answer, not a missing measurement."""
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert any(line.startswith("build") and "wrote 0 of 0" in line
               for line in out), out


def test_an_older_hub_without_a_boot_tag_gets_no_line(tmp_hub, monkeypatch):
    """Back-compat: an old hub answers 200 with no bootAt, so say nothing."""
    _enqueue(tmp_hub, "bt-oldhub")
    real_get = cli.get

    def without_boot(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict) and "bootAt" in body:
            body = {key: value for key, value in body.items()
                    if key not in ("bootAt", "rowsSinceBoot")}
        return status, body

    monkeypatch.setattr(cli, "get", without_boot)
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert not any(line.startswith("build") for line in out), out
