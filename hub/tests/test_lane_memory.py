"""The hub's half of the learned bypass: the per-host lane ledger.

bypass.py keeps lane outcomes per host on disk; the extension mirrors them on
chrome.storage; the hub keeps them in hub.db (schema v11, canonical keys in v12).
These tests pin the semantics shared by all three — proven lanes rotate to the
front, three failures demote, seven days of memory — and the dispatch hint that
reads them.
"""

import json
import time
from pathlib import Path

import pytest
from hub.db import HubDB
from hub.hostnames import host_of, is_loopback_host, normalize_host

from hub import lane_memory


class Lane2Direct:
    def available(self):
        return True


class Lane3Advanced:
    def __init__(self, available=True):
        self._available = available

    def available(self):
        return self._available


class Lane3Widepipe:
    def available(self):
        return True


def item(url, lane=None):
    out = {"url": url}
    if lane:
        out["lane"] = lane
    return out


# ---------------------------------------------------------------- host keys


NORMALIZE_CORPUS = json.loads((Path(__file__).parents[2]
                               / "fixtures" / "host-normalizer-corpus.json").read_text("utf-8"))


@pytest.mark.parametrize("raw,expected", NORMALIZE_CORPUS)
def test_host_keys_share_the_cross_runtime_corpus(raw, expected):
    assert normalize_host(raw) == expected


def test_host_of_normalizes_a_full_url():
    assert host_of("https://WWW.Example.COM.:443/a") == "example.com"
    assert host_of("not a url") == ""


# ---------------------------------------------------------------- pure rules


def test_lane_order_empty_memory_is_exactly_the_default():
    lanes = ["Lane2Direct", "Lane3Advanced", "Lane3Widepipe"]
    assert lane_memory.lane_order("example.com", lanes, {}) == lanes


def test_lane_order_proven_lane_rotates_to_the_front():
    lanes = ["Lane2Direct", "Lane3Advanced"]
    now = time.time()
    memory = {"Lane3Advanced": {"ok": 2, "fail": 0, "ts": now}}
    assert lane_memory.lane_order("example.com", lanes, memory, now=now) == \
        ["Lane3Advanced", "Lane2Direct"]


def test_lane_order_three_failures_demote():
    lanes = ["Lane2Direct", "Lane3Advanced"]
    now = time.time()
    memory = {"Lane2Direct": {"ok": 0, "fail": lane_memory.DEMOTE_AFTER, "ts": now}}
    order = lane_memory.lane_order("example.com", lanes, memory, now=now)
    assert order == ["Lane3Advanced", "Lane2Direct"]


def test_lane_order_a_failed_record_stays_demoted_despite_one_success():
    lanes = ["Lane2Direct", "Lane3Advanced"]
    now = time.time()
    memory = {"Lane2Direct": {"ok": 1, "fail": lane_memory.DEMOTE_AFTER, "ts": now}}
    # The ordering rule reads the raw record: fail >= DEMOTE_AFTER is the back,
    # ok > 0 and fail < DEMOTE_AFTER is the front. A record that carries both
    # counts is demoted — the reset lives in note_lane_outcome (pinned below),
    # so a hand-edited or half-written record cannot promote itself.
    order = lane_memory.lane_order("example.com", lanes, memory, now=now)
    assert order == ["Lane3Advanced", "Lane2Direct"]


def test_lane_order_expired_memory_does_not_reorder():
    lanes = ["Lane2Direct", "Lane3Advanced"]
    stale = time.time() - lane_memory.MEMORY_TTL_SEC - 10
    memory = {"Lane3Advanced": {"ok": 5, "fail": 0, "ts": stale}}
    assert lane_memory.lane_order("example.com", lanes, memory) == lanes


def test_lane_order_unknown_lanes_are_ignored():
    lanes = ["Lane2Direct"]
    now = time.time()
    memory = {"Ghost": {"ok": 9, "fail": 0, "ts": now}}
    assert lane_memory.lane_order("example.com", lanes, memory, now=now) == lanes


def test_fresh_memory_drops_non_dict_records():
    now = time.time()
    memory = {"ok": {"ok": 1, "fail": 0, "ts": now}, "bad": "not-a-record"}
    assert lane_memory.fresh_memory(memory, now=now) == {"ok": memory["ok"]}


def test_classify_lane_error_separates_the_facts():
    assert lane_memory.classify_lane_error(
        "not-a-file: markup body under a media URL (session-gated host?)") == "entitlement"
    assert lane_memory.classify_lane_error("http-403") == "blocked"
    assert lane_memory.classify_lane_error("http-429") == "blocked"
    assert lane_memory.classify_lane_error("stream-broken:Timeout on re-GET") == "blocked"
    assert lane_memory.classify_lane_error("hub-offline") == "unavailable"
    assert lane_memory.classify_lane_error("http-503") == "unavailable"
    assert lane_memory.classify_lane_error("boom", error_class="hub-internal") == "unavailable"
    assert lane_memory.classify_lane_error("yt-dlp-exit-1", error_class="engine-failed") == "internal"
    assert lane_memory.classify_lane_error("something-else") == "internal"
    assert lane_memory.classify_lane_error(None) == "internal"


def test_a_dead_link_is_unavailable_and_never_a_new_bucket():
    """RT-EXPIRED: 410 must not read as blocked (that means "another lane") or
    entitlement (that means "the account"), and it must land in a bucket the
    extension mirror already understands — lib/bypass-advisor.js renders four
    words, so a fifth value here would render as nothing there."""
    for code in ("http-410", "gone", "expired-url", "signing-expired",
                 "playlist link expired"):
        assert lane_memory.classify_lane_error(code) == "unavailable", code
    buckets = {lane_memory.classify_lane_error(code) for code in
               ("not-a-file", "http-403", "hub-offline", "nonsense")}
    assert buckets == {"entitlement", "blocked", "unavailable", "internal"}


# ---------------------------------------------------------------- the ledger


def test_migration_creates_the_ledger(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    rows = db.conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='lane_outcomes'"
    ).fetchall()
    assert rows
    version = db.conn.execute(
        "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").fetchone()
    assert version[0] >= 12


def test_v12_migrates_and_merges_legacy_host_spellings(tmp_path):
    path = tmp_path / "hub.db"
    db = HubDB(path)
    # >= 12, not = 12: a later schema version would otherwise keep `current`
    # above 12 and the v12 merge block below would be skipped entirely.
    db.conn.execute("DELETE FROM schema_version WHERE version >= 12")
    rows = [
        ("WWW.Example.COM.", "Lane2Direct", 1, 2, "blocked", 100.0),
        ("example.com", "Lane2Direct", 3, 1, "internal", 200.0),
        ("EXAMPLE.COM.:443", "Lane3Advanced", 2, 0, None, 150.0),
        ("example.com.", "Lane3Advanced", 1, 1, "blocked", 120.0),
    ]
    for row in rows:
        db.conn.execute(
            "INSERT INTO lane_outcomes(host, lane, ok, fail, status, ts) "
            "VALUES (?, ?, ?, ?, ?, ?)", row)
    db.conn.commit()
    db.close()

    migrated = HubDB(path)
    direct = migrated.lane_outcomes("example.com")["Lane2Direct"]
    assert direct == {"ok": 4, "fail": 3, "status": "internal", "ts": 200.0}
    advanced = migrated.lane_outcomes("WWW.EXAMPLE.COM.:443")["Lane3Advanced"]
    assert advanced == {"ok": 3, "fail": 1, "status": None, "ts": 150.0}
    hosts = migrated.conn.execute("SELECT host FROM lane_outcomes").fetchall()
    assert all(host == normalize_host(host) for (host,) in hosts)
    migrated.close()

    # Reopening is idempotent: the merge must not add the counters again.
    reopened = HubDB(path)
    assert reopened.lane_outcomes("example.com")["Lane2Direct"] == direct


def test_note_and_read_back(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    db.note_lane_outcome("example.com", "Lane2Direct", True)
    db.note_lane_outcome("example.com", "Lane2Direct", False)
    db.note_lane_outcome("example.com", "Lane2Direct", False, status="blocked")
    record = db.lane_outcomes("example.com")["Lane2Direct"]
    assert record["ok"] == 1
    assert record["fail"] == 2
    assert record["status"] == "blocked"

    db.note_lane_outcome("example.com", "Lane2Direct", True)
    record = db.lane_outcomes("example.com")["Lane2Direct"]
    assert record["ok"] == 2
    assert record["fail"] == 0  # a success resets the fail count


def test_note_is_namespaced_per_host_and_best_effort(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    db.note_lane_outcome("a.test", "Lane2Direct", True)
    db.note_lane_outcome("b.test", "Lane2Direct", False)
    assert db.lane_outcomes("a.test")["Lane2Direct"]["ok"] == 1
    assert db.lane_outcomes("b.test")["Lane2Direct"]["fail"] == 1
    # empty host or lane: no row, no raise
    db.note_lane_outcome("", "Lane2Direct", True)
    db.note_lane_outcome("a.test", "", True)
    assert db.lane_outcomes("") == {}


def test_ledger_normalizes_host_spellings(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    db.note_lane_outcome("WWW.Example.COM.:443", "Lane2Direct", True)
    assert db.lane_outcomes("example.com")["Lane2Direct"]["ok"] == 1
    db.note_lane_outcome("example.com.", "Lane2Direct", True)
    assert db.lane_outcomes("EXAMPLE.COM")["Lane2Direct"]["ok"] == 2


@pytest.mark.parametrize("host", [
    "127.0.0.1", "127.0.0.2:8080", "localhost", "api.localhost",
    "::1", "[::1]:18790", "::ffff:127.0.0.1",
])
def test_loopback_spellings_are_not_remote_hosts(host):
    assert is_loopback_host(host) is True
    assert is_loopback_host("cdn.example.com") is False


def test_loopback_self_traffic_never_becomes_lane_learning(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    db.note_lane_outcome("media.test", "Lane2Direct", True)
    for host in ("127.0.0.1", "localhost", "[::1]:18790", "127.0.0.2"):
        db.note_lane_outcome(host, "Lane2Direct", False, status="blocked")
        assert db.lane_outcomes(host) == {}
        assert db.lane_trail(host) == {}

    # A pre-fix self-row remains auditable in SQLite but cannot demote a lane or
    # consume the census. The remote control stays visible and countable.
    db.conn.execute(
        "INSERT INTO lane_outcomes(host, lane, ok, fail, status, ts) "
        "VALUES ('127.0.0.1', 'Lane2Direct', 3, 41, 'internal', 1000)")
    db.conn.commit()
    assert db.lane_outcomes("127.0.0.1") == {}
    rows, total = db.lane_ledger()
    assert total == 1
    assert [(row[0], row[2], row[3]) for row in rows] == [("media.test", 1, 0)]


# ---------------------------------------------------------------- dispatch


def test_choose_lane_default_without_memory():
    from hub.app import choose_lane
    lane2 = Lane2Direct()
    advanced = Lane3Advanced()
    widepipe = Lane3Widepipe()
    chosen = choose_lane(
        item("https://example.com/a.mp4"),
        lane2=lane2, lane3_advanced=advanced, lane3_widepipe=widepipe)
    assert chosen is lane2


def test_choose_lane_network_only_uses_yt_dlp_without_widepipe():
    from hub.app import choose_lane
    advanced = Lane3Advanced(available=True)
    for media in (item("https://example.com/a.mp4"),
                  item("https://example.com/a.m3u8"),
                  item("https://example.com/a.mp4", lane="widepipe")):
        chosen = choose_lane(media, lane2=Lane2Direct(), lane3_advanced=advanced,
                             lane3_widepipe=Lane3Widepipe(), network_only=True)
        assert chosen is advanced


def test_network_refresh_happens_only_for_expired_items():
    from hub.app import _network_fresh_url

    class Lane:
        def __init__(self):
            self.calls = 0

        def _attach_fresh_url(self, item, url, proxies, verdict):
            self.calls += 1
            return {"freshUrl": "https://cdn.test/fresh.mp4"}

    lane = Lane()
    fresh = _network_fresh_url({"url": "https://cdn.test/dead.mp4",
                                "metadata": {"delegatePreviousStatus": "expired"}}, lane)
    assert fresh == "https://cdn.test/fresh.mp4"
    assert lane.calls == 1
    assert _network_fresh_url({"url": "https://cdn.test/live.mp4", "metadata": {}}, lane) \
        == "https://cdn.test/live.mp4"
    assert lane.calls == 1

    class NoFresh:
        def _attach_fresh_url(self, item, url, proxies, verdict):
            return {}

    assert _network_fresh_url({"url": "https://cdn.test/dead.mp4",
                               "pageUrl": "https://site.test/watch/1",
                               "metadata": {"delegatePreviousStatus": "expired"}}, NoFresh()) \
        == "https://site.test/watch/1"


def test_choose_lane_widepipe_is_structural():
    from hub.app import choose_lane
    widepipe = Lane3Widepipe()
    chosen = choose_lane(item("https://example.com/m.m3u8", lane="widepipe"),
                         lane2=Lane2Direct(), lane3_advanced=Lane3Advanced(),
                         lane3_widepipe=widepipe, db=_MemoryDb({}))
    assert chosen is widepipe


def test_choose_lane_promotes_when_direct_is_demoted_and_advanced_proven(tmp_path):
    from hub.app import choose_lane
    db = HubDB(tmp_path / "hub.db")
    db.note_lane_outcome("example.com", "Lane2Direct", False)
    db.note_lane_outcome("example.com", "Lane2Direct", False)
    db.note_lane_outcome("example.com", "Lane2Direct", False, status="blocked")
    db.note_lane_outcome("example.com", "Lane3Advanced", True)
    lane2 = Lane2Direct()
    advanced = Lane3Advanced(available=True)
    chosen = choose_lane(item("https://WWW.Example.COM.:443/a.mp4"),
                         lane2=lane2, lane3_advanced=advanced,
                         lane3_widepipe=Lane3Widepipe(), db=db)
    assert chosen is advanced


def test_choose_lane_probes_an_untried_advanced_lane(tmp_path):
    """RT-PROBE: the gate used to demand proof the advanced lane could only get
    by being chosen, so it was never chosen. Measured 2026-12-14 on the live
    ledger: 29 rows over 27 hosts and ZERO of them Lane3Advanced, with yt-dlp
    present on the machine (probe_binaries) and cdn.gff.network sitting at
    fail=153, fifty times the threshold. An untried lane is now a candidate."""
    from hub.app import choose_lane
    db = HubDB(tmp_path / "hub.db")
    for _ in range(lane_memory.DEMOTE_AFTER):
        db.note_lane_outcome("example.com", "Lane2Direct", False, status="internal")
    lane2 = Lane2Direct()
    advanced = Lane3Advanced(available=True)
    chosen = choose_lane(item("https://example.com/a.mp4"),
                         lane2=lane2, lane3_advanced=advanced,
                         lane3_widepipe=Lane3Widepipe(), db=db)
    assert chosen is advanced
    db.close()


def test_choose_lane_stops_probing_once_the_probes_are_spent(tmp_path):
    """The probe is bounded: DEMOTE_AFTER advanced failures with no success and
    the lane goes back to sleep for the rest of the TTL. Without the cap the hub
    would keep feeding yt-dlp subprocesses to a host it has proved nothing about,
    on one 16 GB card with four downloads in flight."""
    from hub.app import choose_lane
    db = HubDB(tmp_path / "hub.db")
    for _ in range(lane_memory.DEMOTE_AFTER):
        db.note_lane_outcome("example.com", "Lane2Direct", False, status="internal")
        db.note_lane_outcome("example.com", "Lane3Advanced", False, status="internal")
    chosen = choose_lane(item("https://example.com/a.mp4"),
                         lane2=Lane2Direct(), lane3_advanced=Lane3Advanced(True),
                         lane3_widepipe=Lane3Widepipe(), db=db)
    assert chosen.__class__ is Lane2Direct
    db.close()


def test_a_promoted_success_ends_the_demotion(tmp_path):
    """RT-PROBE's exit. `fail` can only be reset by a run, and a demoted lane
    does not run, so a working demotion was also a permanent one -- the plain
    lane held its punishment count until the whole record aged out at seven
    days. The worker clears it when the lane the demotion chose finishes the
    item, so the next item goes back to the plain lane and re-earns the verdict."""
    from hub.app import choose_lane
    db = HubDB(tmp_path / "hub.db")
    for _ in range(lane_memory.DEMOTE_AFTER):
        db.note_lane_outcome("example.com", "Lane2Direct", False, status="internal")
    promoted = choose_lane(item("https://example.com/a.mp4"), lane2=Lane2Direct(),
                           lane3_advanced=Lane3Advanced(True),
                           lane3_widepipe=Lane3Widepipe(), db=db)
    assert promoted.__class__ is Lane3Advanced, "the probe never fired"
    assert db.reset_lane_fail("example.com", "Lane2Direct") is True
    back = choose_lane(item("https://example.com/a.mp4"), lane2=Lane2Direct(),
                       lane3_advanced=Lane3Advanced(True),
                       lane3_widepipe=Lane3Widepipe(), db=db)
    assert back.__class__ is Lane2Direct, "the demotion did not end"
    db.close()


def test_reset_lane_fail_expires_a_punishment_not_the_evidence(tmp_path):
    db = HubDB(tmp_path / "hub.db")
    for _ in range(4):
        db.note_lane_outcome("example.com", "Lane2Direct", False, status="blocked")
    assert db.reset_lane_fail("EXAMPLE.COM.:443", "Lane2Direct") is True
    record = db.lane_outcomes("example.com")["Lane2Direct"]
    assert record["fail"] == 0, record
    assert record["ok"] == 0 and record["status"] == "blocked", record
    # Nothing to clear is a fact, not an error, in three shapes.
    assert db.reset_lane_fail("example.com", "Lane2Direct") is False
    assert db.reset_lane_fail("", "Lane2Direct") is False
    assert db.reset_lane_fail("never.seen", "Lane2Direct") is False
    db.close()


def test_choose_lane_advanced_tag_is_untouched(tmp_path):
    from hub.app import choose_lane
    db = HubDB(tmp_path / "hub.db")
    db.note_lane_outcome("example.com", "Lane2Direct", False)
    advanced = Lane3Advanced(available=True)
    chosen = choose_lane(item("https://example.com/a.mp4", lane="advanced"),
                         lane2=Lane2Direct(), lane3_advanced=advanced,
                         lane3_widepipe=Lane3Widepipe(), db=db)
    assert chosen is advanced


class _MemoryDb:
    """A db stand-in for the pure dispatch tests: fixed lane outcomes."""

    def __init__(self, outcomes):
        self._outcomes = outcomes

    def lane_outcomes(self, host):
        return self._outcomes.get(host, {})


# ---------------------------------------------------------------- the route


def test_lane_stats_requires_a_host(tmp_hub):
    # The fixture client carries the bearer header by default.
    r = tmp_hub.client.get("/lane-stats")
    assert r.status_code == 400


def test_lane_stats_reads_the_ledger(tmp_hub):
    tmp_hub.db.note_lane_outcome("example.com", "Lane2Direct", True)
    r = tmp_hub.client.get("/lane-stats?host=example.com")
    assert r.status_code == 200
    body = r.json()
    assert body["host"] == "example.com"
    assert body["lanes"]["Lane2Direct"]["ok"] == 1


def test_lane_stats_needs_auth(tmp_hub):
    # The fixture client carries the bearer header by default; a plain client
    # is the unauthenticated caller the route must refuse.
    import httpx
    plain = httpx.Client(base_url=f"http://127.0.0.1:{tmp_hub.port}", timeout=10.0)
    r = plain.get("/lane-stats?host=example.com")
    assert r.status_code in (401, 403)
