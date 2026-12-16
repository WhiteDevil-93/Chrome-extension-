"""RT-ROUTE-AUDIT: `540 unstamped` was a count of silence, not a gap in the audit.

The hop line exists to answer one privacy question — did every byte leave through the
Tor exit, or did some ride the home line? — and on the live table it answered
`hops engine 12, tor:9055 5 | 540 unstamped`. That line cannot be read: 540 silence
rows sit beside 17 real answers, and nothing on it says whether the silence covers
18.5 GB of finished downloads or a queue of rows that never started.

Measured 2026-12-16, live hub.db (557 rows):

    rows that MOVED bytes, by hop:   (unstamped) 426   engine 11   tor:9055 1
    status of the moved-but-unstamped rows: complete 424, cancelled 1, failed 1
    bytes: 18.4 GB unattributed of the table's 18.5 GB

So the honest reading is not "mostly the engine" — it is **424 completed files whose
hop the hub never recorded**, and exactly one moved row that proves the exit works.
The distinction that turns silence into an audit is movement: a `queued` row cancelled
before it started never touched the network, so its blank route is not a hole. Rows
AND bytes, because the claim is about bytes — 1 attributed row of 557 is a coverage
number a row count hides behind small rows.

Nothing here changes what the lanes stamp; it makes the tally say what it knows.
"""

from hub import cli
from hub.db import HubDB


def _enqueue(tmp_hub, item_id, url=None):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": url or f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    return item_id


# ---------------------------------------------------------------- controls first


def test_control_an_empty_table_is_zero_everywhere(tmp_hub):
    audit = tmp_hub.db.route_audit()
    assert audit == {"stamped": 0, "unstamped": 0, "movedStamped": 0,
                     "movedUnstamped": 0, "bytesStamped": 0, "bytesUnstamped": 0,
                     "rowsUnproxied": 0, "bytesUnproxied": 0,
                     # RT-RECENTHOP: the window over rows that moved bytes, so a
                     # merged fix can be seen working instead of being quoted as
                     # a permanent condition.
                     "recentMoved": 0, "recentStamped": 0, "recentUnproxied": 0}


def test_control_a_fully_stamped_table_has_no_hole(tmp_hub):
    _enqueue(tmp_hub, "audit-stamped")
    tmp_hub.db.update_item("audit-stamped", status="complete", bytesDone=5000,
                           route="socks5h://127.0.0.1:9055")
    audit = tmp_hub.db.route_audit()
    assert audit["movedUnstamped"] == 0 and audit["bytesUnstamped"] == 0
    assert audit["stamped"] == 1 and audit["movedStamped"] == 1
    assert audit["bytesStamped"] == 5000


# ------------------------------------------------------------- the split that matters


def test_a_row_that_never_ran_is_silence_not_a_hole(tmp_hub):
    """The whole point. Cancelled before it pulled a byte, so the blank route
    proves nothing about the network — it must not dilute the number of holes."""
    _enqueue(tmp_hub, "audit-never-ran")
    tmp_hub.db.update_item("audit-never-ran", status="cancelled", bytesDone=0,
                           route=None)
    audit = tmp_hub.db.route_audit()
    assert audit["unstamped"] == 1
    assert audit["movedUnstamped"] == 0 and audit["bytesUnstamped"] == 0


def test_a_completed_file_with_no_hop_recorded_is_a_real_hole(tmp_hub):
    """The live shape, both sides of the split in one table: 90 MB nobody can
    attribute beside 1 MB that names the exit."""
    _enqueue(tmp_hub, "audit-hole")
    tmp_hub.db.update_item("audit-hole", status="complete", bytesDone=90_000_000)
    _enqueue(tmp_hub, "audit-proof")
    tmp_hub.db.update_item("audit-proof", status="complete", bytesDone=1_000_000,
                           route="socks5h://127.0.0.1:9055")
    audit = tmp_hub.db.route_audit()
    assert audit["movedUnstamped"] == 1 and audit["movedStamped"] == 1
    assert audit["bytesUnstamped"] == 90_000_000
    assert audit["bytesStamped"] == 1_000_000


def test_an_empty_string_route_is_silence_not_a_hop():
    """Lanes write NULL, but a column written by hand or by an older path can hold
    ''. Counting '' as a hop would invent a destination and shrink the hole."""
    import sqlite3
    db = HubDB.__new__(HubDB)
    db.conn = sqlite3.connect(":memory:")
    db.conn.execute("CREATE TABLE items (itemId TEXT, route TEXT, bytesDone INTEGER)")
    db.conn.executemany("INSERT INTO items VALUES (?,?,?)",
                        [("a", "", 1000), ("b", None, 2000), ("c", "engine", 4000)])
    audit = db.route_audit()
    assert audit["unstamped"] == 2 and audit["stamped"] == 1
    assert audit["movedUnstamped"] == 2 and audit["bytesUnstamped"] == 3000


# ------------------------------------------------------------------- what surfaces


def test_summary_carries_the_audit_for_the_console(tmp_hub, pair_token):
    """/api/summary is the console's only read (app.py answers it with
    `jobs.db.queue_summary(...)`), so the coverage has to travel on that payload."""
    _enqueue(tmp_hub, "audit-summary")
    tmp_hub.db.update_item("audit-summary", status="complete", bytesDone=42,
                           route="engine")
    summary = tmp_hub.db.queue_summary()
    assert set(summary["routeAudit"]) == {"stamped", "unstamped", "movedStamped",
                                          "movedUnstamped", "bytesStamped",
                                          "bytesUnstamped", "rowsUnproxied",
                                          "bytesUnproxied",
                                          # RT-RECENTHOP: the window travels with
                                          # the rest, or the console cannot quote it.
                                          "recentMoved", "recentStamped",
                                          "recentUnproxied"}
    assert summary["routeAudit"]["stamped"] == 1
    # And the route itself, not just the db method.
    body = tmp_hub.client.get("/api/summary").json()
    assert body["routeAudit"]["stamped"] == 1


def test_the_clause_names_the_rows_and_the_bytes():
    clause = cli._route_audit_clause({"stamped": 17, "movedUnstamped": 426,
                                      "bytesUnstamped": 18_400_000_000})
    assert "426 pulled bytes" in clause, clause
    assert "GB" in clause, clause


def test_the_clause_says_nothing_for_an_older_hub():
    """The CLI is client-side and the hub is a running process: an older
    /api/summary has no routeAudit, and the line must degrade to what it said
    before rather than print a zero that reads as 'no holes'."""
    assert cli._route_audit_clause(None) == ""
    assert cli._route_audit_clause({}) == ""
    assert cli._route_audit_clause({"stamped": 0, "movedUnstamped": 0}) == ""
    assert cli._route_audit_clause({"stamped": 3, "movedUnstamped": 0}) \
        == ", every row that pulled bytes has a hop"


def test_routes_verb_prints_the_audit_and_survives_its_absence(tmp_hub):
    """One live read of the verb: the unstamped sentence stays (RT-ROUTE), and the
    audit line is appended when the hub answers with the field."""
    _enqueue(tmp_hub, "audit-verb-hole")
    tmp_hub.db.update_item("audit-verb-hole", status="complete", bytesDone=9_000_000)
    out = []
    code = cli.run(["routes"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    joined = "\n".join(out)
    assert "1 unstamped" in joined, joined
    assert "audit   " in joined and "pulled bytes" in joined, joined


# ------------------------------------------- RT-EGRESS-TRUTH: attributed != off-box


def test_control_an_exit_route_is_not_counted_as_unproxied(tmp_hub):
    """The control the whole claim needs: a row that named the SOCKS exit must not
    be swept into the disclosure count, or the line cries wolf."""
    _enqueue(tmp_hub, "egress-exit")
    tmp_hub.db.update_item("egress-exit", status="complete", bytesDone=991_017,
                           route="socks5h://127.0.0.1:9055")
    audit = tmp_hub.db.route_audit()
    assert audit["rowsUnproxied"] == 0 and audit["bytesUnproxied"] == 0
    assert cli._unproxied_line(audit) == ""


def test_engine_home_and_bypassed_are_all_the_home_line(tmp_hub):
    """RT-EGRESS-TRUTH. `engine` is the word for a widepipe run: its segment
    downloader IS proxied (widepipe_segments.py:387-393 passes `proxies=`), but the
    hub spawned the widepipe child without `WIDEPIPE_SOCKS_PROXY`, so the engine's
    own requests took `direct`, and `home` / `direct` are the plain lane's words for
    the same disclosure. None of the three can prove the exit. Measured live with
    hidden_pull ON: engine 15 rows / 1,322,697,054 bytes vs socks5h 8 rows /
    991,017 bytes — 99.93 % of the attributed bytes sit on an ambiguous hop."""
    for item_id, route, size in (("egress-engine", "engine", 1_000_000_000),
                                 ("egress-home", "home", 200_000_000),
                                 ("egress-bypassed", "direct", 300_000_000),
                                 ("egress-exit", "socks5h://127.0.0.1:9055", 1_000_000)):
        _enqueue(tmp_hub, item_id)
        tmp_hub.db.update_item(item_id, status="complete", bytesDone=size, route=route)
    audit = tmp_hub.db.route_audit()
    assert audit["rowsUnproxied"] == 3 and audit["bytesUnproxied"] == 1_500_000_000
    # RT-RECENTHOP: every row in this fixture is recent, so the window agrees with
    # the lifetime count and the live verdict is the one printed. The mechanism
    # clause ("the widepipe child gets no WIDEPIPE_SOCKS_PROXY") is now only used
    # when a hub predates the window — see test_route_youth.py — because with a
    # window the line can say whether the leak is still happening.
    assert (audit["recentMoved"], audit["recentUnproxied"]) == (4, 3), audit
    line = cli._unproxied_line(audit)
    assert "rides a hop with no exit proof" in line, line
    assert "(engine/home/bypassed) - 3 of the last 4 moving rows still do" in line, line
    assert "3 row(s)" in line and "GB" in line, line


def test_the_line_says_nothing_for_an_older_hub_or_a_clean_table():
    assert cli._unproxied_line(None) == ""
    assert cli._unproxied_line({}) == ""
    assert cli._unproxied_line({"rowsUnproxied": 0, "bytesUnproxied": 0}) == ""
