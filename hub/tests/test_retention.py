"""RT-RETAIN: the 7-day history guillotine was hard-coded, unconfigurable and silent.

Measured while writing it: `hub/__main__.py` called `db.prune_terminal()` with no
argument — so `days` was the default 7 — exactly once, at boot, and nothing in
config.json, `/health`, the console or the CLI could see or change it. The live
`hub/hub.db` on this machine spans 2026-12-09..2026-12-14, i.e. nothing was older
than seven days YET: the first cut falls around 2026-12-16 and the only symptom
would have been the operator's download history getting shorter with no log line
saying why. `days <= 0` now means keep every terminal row, which is what a
download library wants, while the ledger trim still runs.
"""

import time

import pytest

from hub import cli
from hub.db import HubDB

TERMINAL = ["complete", "failed", "expired", "cancelled"]


def _stamp(days_ago: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S",
                         time.gmtime(time.time() - days_ago * 86400)) + "Z"


@pytest.fixture
def rawdb(tmp_path):
    """A bare HubDB: no server, so no worker thread can move a row mid-assertion."""
    db = HubDB(tmp_path / "raw.db")
    yield db
    db.close()


def _seed(rawdb, item_id, status, *, age_days=40.0, job_id=None):
    job_id = job_id or f"job-{item_id}"
    rawdb.create_job({"jobId": job_id, "created_at": _stamp(age_days),
                      "updated_at": _stamp(age_days), "lane": "server-safe"})
    rawdb.create_item({"itemId": item_id, "jobId": job_id,
                       "url": f"https://x.test/{item_id}.mp4", "lane": "server-safe",
                       "status": status, "created_at": _stamp(age_days),
                       "updated_at": _stamp(age_days)})
    return item_id


def _ids(rawdb):
    return {r[0] for r in rawdb.conn.execute("SELECT itemId FROM items").fetchall()}


def _ledger_count(rawdb):
    return rawdb.conn.execute("SELECT COUNT(*) FROM ledger").fetchone()[0]


def _ledger(rawdb, n):
    for i in range(n):
        rawdb.insert_ledger_event({"ledgerId": f"led-{i}", "jobId": "job-seed",
                                   "itemId": "seed", "stage": "queued",
                                   "ts": _stamp(1.0 + i / 1000.0), "queueDepth": i})


# ------------------------------------------------------------------- the control


def test_control_fresh_terminal_rows_survive_the_default_prune(rawdb):
    """Control: nothing older than the window may die. If THIS deletes rows, every
    claim below about days=0 is meaningless."""
    for i, status in enumerate(TERMINAL):
        _seed(rawdb, f"fresh-{i}", status, age_days=0.0)
    result = rawdb.prune_terminal()
    assert result["itemsPruned"] == 0
    assert result["jobsPruned"] == 0
    assert _ids(rawdb) == {f"fresh-{i}" for i in range(len(TERMINAL))}


def test_control_aged_terminal_rows_do_die_at_one_day(rawdb):
    """Positive control in the other direction: the prune is not a no-op, so the
    days=0 result below is a decision and not the function doing nothing."""
    for i, status in enumerate(TERMINAL):
        _seed(rawdb, f"aged-{i}", status, age_days=40.0)
    result = rawdb.prune_terminal(days=1)
    assert result["itemsPruned"] == 4
    assert _ids(rawdb) == set()
    # M-37 lockstep: a job whose item rows are all gone is history.
    assert result["jobsPruned"] == 4


# ------------------------------------------------------ the falsifier: days = 0


def test_days_zero_keeps_aged_rows_but_still_trims_the_ledger(rawdb):
    """The falsifier. `days=0` must mean "keep the rows", not "delete everything
    older than now" — and it must NOT quietly disable the ledger trim, because the
    ledger is queue-pressure samples and grows while the hub runs whether or not
    item rows are kept."""
    _seed(rawdb, "aged-complete", "complete", age_days=40.0)
    _seed(rawdb, "aged-expired", "expired", age_days=40.0)
    _ledger(rawdb, 12)
    assert _ledger_count(rawdb) == 12
    result = rawdb.prune_terminal(days=0, keep_events=3)
    assert result["itemsPruned"] == 0
    assert _ids(rawdb) == {"aged-complete", "aged-expired"}
    assert _ledger_count(rawdb) == 3
    assert result["ledgerKept"] == 3
    # Jobs are only history when their rows are, so they survive too.
    assert result["jobsPruned"] == 0


@pytest.mark.parametrize("days", [0, -1])
def test_zero_and_negative_both_mean_keep_rows(rawdb, days):
    """Negative must not become "older than the future" and delete nothing by
    accident in a way that differs from 0 — same verdict either way."""
    _seed(rawdb, "kept", "complete", age_days=40.0)
    result = rawdb.prune_terminal(days=days)
    assert result["keepRows"] is False
    assert result["itemsPruned"] == 0
    assert _ids(rawdb) == {"kept"}


def test_non_terminal_status_never_age_out(rawdb):
    """queued/downloading are live work, not history: an old queued row is a URL
    that has been waiting, and deleting it deletes the download."""
    _seed(rawdb, "queued-old", "queued", age_days=90.0)
    _seed(rawdb, "downloading-old", "downloading", age_days=90.0)
    _seed(rawdb, "complete-old", "complete", age_days=90.0)
    result = rawdb.prune_terminal(days=7)
    assert result["itemsPruned"] == 1
    assert _ids(rawdb) == {"queued-old", "downloading-old"}


def test_the_return_dict_names_its_own_policy(rawdb):
    """The caller prints from this dict; a key that does not exist silently becomes
    a default in the log line, which is how a boot log starts lying."""
    result = rawdb.prune_terminal(days=0, keep_events=5)
    assert result["days"] == 0
    assert result["keepRows"] is False
    assert set(result) == {"itemsPruned", "jobsPruned", "days", "keepRows", "ledgerKept"}
    result = rawdb.prune_terminal(days=7, keep_events=5)
    assert result["days"] == 7 and result["keepRows"] is True


# ------------------------------------------------------------------- the resolver


@pytest.mark.parametrize("value,expected", [
    (None, 7),          # key absent = default, NOT "keep forever"
    (0, 0), ("0", 0),   # explicit zero = keep every row
    (7, 7), ("14", 14), ("  30  ", 30),
    ("abc", 7),         # typo falls back to the default, never to 0
    ("", 7),
    (True, 7),          # a bool in a numeric knob is a config bug, not 1 day
])
def test_one_resolver_three_readers(value, expected):
    """boot_server, /health and the tests all read the knob through this, so the
    boot log and the console cannot disagree about the number."""
    assert HubDB.retention_days(value) == expected


# --------------------------------------------------------------------- /health


HEALTH_KEYS = {"status", "version", "uptime", "port", "instance",
               "deprecatedEventTokenUses", "egress"}


def test_health_carries_the_policy_without_losing_what_it_had(tmp_hub):
    """The automatic-fail list includes breaking a consumer, so the pre-existing
    keys are asserted present, not just the new one."""
    body = tmp_hub.client.get("/health").json()
    assert HEALTH_KEYS <= set(body), sorted(HEALTH_KEYS - set(body))
    policy = body["retention"]
    assert isinstance(policy, dict)
    # The test fixture sets no retention_days, so the default is what must show.
    assert policy["days"] == 7
    assert policy["prunedOnlyAtBoot"] is True
    assert policy["keepFailedParts"] is False


def test_the_reported_number_is_read_from_config_not_hardcoded(tmp_hub):
    """Falsifier for the hard-coding failure: if /health printed a literal 7 this
    still passes; if it reads config, changing config changes the answer without a
    restart — and the running hub is the thing the console talks to."""
    tmp_hub.config["retention_days"] = 0
    assert tmp_hub.client.get("/health").json()["retention"]["days"] == 0
    tmp_hub.config["retention_days"] = "30"
    assert tmp_hub.client.get("/health").json()["retention"]["days"] == 30
    tmp_hub.config["keep_failed_parts"] = True
    assert tmp_hub.client.get("/health").json()["retention"]["keepFailedParts"] is True


# -------------------------------------------------------------------------- CLI


@pytest.mark.parametrize("health", [None, {}, {"status": "ok"},
                                    {"retention": "not-a-dict"}])
def test_history_line_stays_silent_when_the_hub_said_nothing(health):
    """A status line that invents a policy would make a privacy-shaped claim the
    hub never made — the migration window has a real hub answering without the key."""
    assert cli.history_line(health) is None


def test_history_line_says_at_boot_because_that_is_the_whole_warning():
    line = cli.history_line({"retention": {"days": 7, "keepFailedParts": False}})
    assert "7d" in line and "at boot" in line
    assert "part" not in line


def test_history_line_zero_days_and_kept_parts():
    line = cli.history_line({"retention": {"days": 0, "keepFailedParts": True}})
    assert "retention_days 0" in line
    assert "failed .part files kept" in line


def test_hub_status_prints_exactly_one_history_line(tmp_hub):
    """Against the running test hub, end to end: the verb, not the helper."""
    lines = []
    code = cli.verb_status(f"http://127.0.0.1:{tmp_hub.port}",
                           tmp_hub.config["token"], lines.append)
    assert code == 0
    history = [ln for ln in lines if ln.startswith("history ")]
    assert len(history) == 1, lines
    assert "7d" in history[0]
