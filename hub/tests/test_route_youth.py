"""RT-RECENTHOP: a diagnostic that reports history in the present tense can never
go green, so the operator cannot see a fix they paid for land.

Measured 2026-12-16 on the live hub, three separate instances of the same shape:

    hops      `536 unstamped, of which 425 pulled bytes (18.0 GB)`
    unproxied `3.3 GB on 56 row(s) rides a hop with no exit proof
                - the widepipe child gets no WIDEPIPE_SOCKS_PROXY`

The second one was already false as stated: `widepipe_env`
(lane3_widepipe.py:112-133) hands the child `WIDEPIPE_SOCKS_PROXY`, yet the line
still read 56 rows because it counts the whole table. Same for the first: RT-ROUTE
began stamping hops partway through the corpus, and the newest row of the legacy
`hub-offline`/`http-410` cohort is dated 2026-12-14. Neither line can reach zero,
so neither line can confirm anything — and the operator's rule is that the hub and
the minting stay hidden, which makes "is the leak still happening?" the question
worth a line.

Fix: the lifetime figures stay exactly as they were, and the audit gains a window
over the rows that actually MOVED bytes — `recentMoved` / `recentStamped` /
`recentUnproxied` — which the two status lines then quote.
"""

from hub import cli
from hub.db import HubDB

EXIT_URL = "socks5h://127.0.0.1:9055"


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    return item_id


# ---------------------------------------------------------------- controls first


def test_control_the_new_fields_exist_and_start_at_zero(tmp_hub):
    audit = tmp_hub.db.route_audit()
    for key in ("recentMoved", "recentStamped", "recentUnproxied"):
        assert key in audit, audit
        assert audit[key] == 0, audit


def test_control_the_lifetime_numbers_are_untouched(tmp_hub):
    """The window must not quietly redefine the numbers already pinned elsewhere:
    RT-ROUTE-AUDIT's whole test file reads the lifetime figures."""
    _enqueue(tmp_hub, "youth-old")
    _enqueue(tmp_hub, "youth-new")
    tmp_hub.db.update_item("youth-old", status="complete", bytesDone=1000, route="")
    tmp_hub.db.update_item("youth-new", status="complete", bytesDone=2000,
                           route=EXIT_URL)
    audit = tmp_hub.db.route_audit()
    assert (audit["movedStamped"], audit["movedUnstamped"]) == (1, 1), audit
    assert (audit["bytesStamped"], audit["bytesUnstamped"]) == (2000, 1000), audit


# ------------------------------------------------------------------- the window


def test_the_window_only_counts_rows_that_moved(tmp_hub):
    """A `queued` row that never started must not dilute the recent figure — the
    same rule RT-ROUTE-AUDIT established for the lifetime numbers."""
    for index in range(3):
        _enqueue(tmp_hub, f"youth-mover-{index}")
        tmp_hub.db.update_item(f"youth-mover-{index}", status="complete",
                               bytesDone=500, route="engine")
    for index in range(5):
        _enqueue(tmp_hub, f"youth-idler-{index}")  # never pulled a byte
    audit = tmp_hub.db.route_audit(recent=10)
    assert audit["recentMoved"] == 3, audit
    assert audit["recentStamped"] == 3, audit
    assert audit["recentUnproxied"] == 3, audit


def test_the_window_is_a_cap_and_not_a_redefinition(tmp_hub):
    """Six moving rows, a window of two: the window says two, the lifetime
    figures still say six."""
    for index in range(6):
        item_id = f"youth-many-{index}"
        _enqueue(tmp_hub, item_id)
        tmp_hub.db.update_item(item_id, status="complete", bytesDone=100,
                               route="engine")
    narrow = tmp_hub.db.route_audit(recent=2)
    assert (narrow["recentMoved"], narrow["recentUnproxied"]) == (2, 2), narrow
    assert narrow["rowsUnproxied"] == 6, narrow
    whole = tmp_hub.db.route_audit(recent=50)
    assert whole["recentMoved"] == 6, whole


def test_a_recent_exit_row_is_counted_but_not_blamed(tmp_hub):
    """An attributed row that rode the proxy is proof, not a hole — and this is
    the state the operator is trying to reach: rows stamped, none unproxied."""
    _enqueue(tmp_hub, "youth-exit")
    tmp_hub.db.update_item("youth-exit", status="complete", bytesDone=991_017,
                           route=EXIT_URL)
    audit = tmp_hub.db.route_audit()
    assert audit["recentMoved"] == 1 and audit["recentUnproxied"] == 0, audit


# ------------------------------------------------------------ what the lines say


def test_the_hops_line_says_whether_the_hub_is_stamping_now():
    audit = {"stamped": 95, "unstamped": 536, "movedUnstamped": 425,
             "bytesUnstamped": 18_000_000_000,
             "recentMoved": 50, "recentStamped": 50, "recentUnproxied": 0}
    clause = cli._route_audit_clause(audit)
    assert "last 50 moving rows: every one stamped" in clause, clause


def test_the_hops_line_still_names_a_live_hole():
    audit = {"stamped": 95, "unstamped": 536, "movedUnstamped": 425,
             "bytesUnstamped": 18_000_000_000,
             "recentMoved": 50, "recentStamped": 47, "recentUnproxied": 3}
    clause = cli._route_audit_clause(audit)
    assert "last 50 moving rows: 3 unstamped" in clause, clause


def test_the_unproxied_line_lets_gone_be_gone():
    """The live complaint: 56 lifetime rows, none of them recent. The line may
    report the corpus, but it must stop accusing the child process."""
    audit = {"rowsUnproxied": 56, "bytesUnproxied": 3_300_000_000,
             "recentMoved": 50, "recentUnproxied": 0}
    line = cli._unproxied_line(audit)
    assert "none of the last 50 moving rows" in line, line
    assert "WIDEPIPE_SOCKS_PROXY" not in line, line


def test_the_unproxied_line_still_accuses_when_the_leak_is_live():
    audit = {"rowsUnproxied": 56, "bytesUnproxied": 3_300_000_000,
             "recentMoved": 50, "recentUnproxied": 8}
    line = cli._unproxied_line(audit)
    assert "8 of the last 50 moving rows still do" in line, line
    assert "WIDEPIPE_SOCKS_PROXY" not in line, line


def test_control_a_hub_that_predates_the_fields_keeps_its_sentence(tmp_hub):
    """/api/summary from an older process has no window, so the old wording must
    survive rather than print `none of the last 0 moving rows`."""
    audit = {"rowsUnproxied": 56, "bytesUnproxied": 3_300_000_000}
    line = cli._unproxied_line(audit)
    assert "WIDEPIPE_SOCKS_PROXY" in line, line
    assert "last" not in line, line
    # Quoted from the live hub (which still runs the pre-window process): the
    # separator is part of the sentence, and the first cut of this change dropped
    # it, printing "(engine/home/bypassed) the widepipe child gets no ..." with no
    # joiner. Pin it so the fallback stays readable, not merely present.
    assert "(engine/home/bypassed) - the widepipe child" in line, line
    assert cli._route_audit_clause({"movedUnstamped": 4, "bytesUnstamped": 40}) == \
        ", of which 4 pulled bytes (40 B)"


def _routes_canned(monkeypatch, summary):
    """Drive `hub routes` with a canned /health + /api/summary, no hub process."""
    canned = {
        "/health": (200, {"status": "ok", "version": "0", "port": 1, "uptime": 1}),
        "/api/summary": (200, summary),
    }
    monkeypatch.setattr(cli, "get", lambda base, token, path: canned.get(path, (0, {})))
    out = []
    assert cli.verb_routes("http://127.0.0.1:1", "tok", out.append) == cli.EXIT_OK
    return out


def test_hub_routes_puts_the_clause_on_the_silence_rows(monkeypatch):
    """RT-AUDITWORD — ", of which N pulled bytes" counts into the UNSTAMPED rows.

    Bolted onto the audit line instead, the live hub printed
    `audit 114 stamped / 42 stamped and moving, of which 425 pulled bytes
    (18.0 GB)` — a sentence whose second number is bigger than the first and
    belongs to a different population. `hub status` had it right all along; this
    is the same clause on the same host sentence in the second verb.
    """
    out = _routes_canned(monkeypatch, {
        "routes": {"engine": 64, "(unstamped)": 536},
        "routeAudit": {"stamped": 114, "movedStamped": 42, "movedUnstamped": 425,
                       "bytesUnstamped": 18_000_000_000,
                       "bytesStamped": 5_900_000_000,
                       "recentMoved": 50, "recentStamped": 42},
        "total": 650})
    silence = [line for line in out if "unstamped (predates" in line]
    assert len(silence) == 1, out
    assert "of which 425 pulled bytes" in silence[0], silence[0]
    assert "last 50 moving rows: 8 unstamped" in silence[0], silence[0]
    audit = [line for line in out if "stamped and moving" in line]
    assert len(audit) == 1, out
    assert "of which" not in audit[0], audit[0]
    assert "of bytes attributed" in audit[0], audit[0]


def test_the_hop_clause_lands_on_the_audit_line_when_nothing_is_silent(monkeypatch):
    """No silence rows means the clause can only be the "every row that pulled
    bytes has a hop" variant, and that sentence is about the audited rows — so
    it stays on the audit line rather than vanishing with the missing line."""
    out = _routes_canned(monkeypatch, {
        "routes": {"engine": 8, "tor:9055": 2},
        "routeAudit": {"stamped": 10, "movedStamped": 10, "movedUnstamped": 0,
                       "bytesStamped": 1_200_000},
        "total": 10})
    assert not [line for line in out if "unstamped (predates" in line], out
    audit = [line for line in out if "stamped and moving" in line]
    assert len(audit) == 1, out
    assert "every row that pulled bytes has a hop" in audit[0], audit[0]
