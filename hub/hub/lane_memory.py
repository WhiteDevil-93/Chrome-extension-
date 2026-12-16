"""Per-host lane memory for the hub — the server-side half of the learned bypass.

bypass.py keeps lane outcomes per host on disk (lane-memory.json); the
extension mirrors them on chrome.storage (lib/bypass-advisor.js). This is the
hub's copy: the ledger lives in hub.db (table lane_outcomes, introduced in schema
v11 with canonical host keys in v12), and the rules are the same everywhere —
proven lanes rotate to the front, a lane that fails three times is demoted, memory
expires after seven days.

The rules are pure functions over a {lane: record} dict so the db layer stays
dumb and the tests can pin the semantics without a database.
"""

from __future__ import annotations

import time

MEMORY_TTL_SEC = 7 * 24 * 3600
DEMOTE_AFTER = 3
# The lane every demotion is about: the dispatcher only ever demotes the plain
# lane in favour of another one, and `reset_lane_fail` is called with this name.
PLAIN_LANE = "Lane2Direct"

# The lane's bare error code becomes a word — the hub mirror of bypass.py's
# classify. A members-only wall and a bot wall are different facts: one needs
# the account, the other needs a different lane.
ENTITLEMENT_HINTS = ("session-gated", "not-a-file", "members", "subscribe",
                     "pay-per-view")
BLOCKED_HINTS = ("http-401", "http-403", "http-429", "stream-broken",
                 "access-denied")
# A dead signed link says nothing about the lane that noticed it. Checked
# first: these codes must never be read as entitlement or blocked, and the
# bucket reuses "unavailable" rather than inventing a fifth value — the
# extension mirror (lib/bypass-advisor.js) only understands the four.
DEAD_LINK_HINTS = ("http-410", "gone", "expired")
# RT-PROXYDOWN: a dead exit says nothing about the lane that noticed it either,
# and its codes must not fall through to "internal" (the default) and read as a
# lane defect. Phrasings rather than the word "proxy", for the same reason as
# protocol.PROXY_FAILURE_HINTS - a code that merely names a host containing
# "proxy" is not a dead exit - and checked next to the hub-offline arm rather
# than first, so a 403/429 code is still read as a wall before it is read as a
# hop that died.
PROXY_HINTS = ("proxy-down", "socks", "proxyerror", "cannot connect to proxy",
               "proxy scheme", "tunnel connection failed")


def classify_lane_error(code, error_class="") -> str:
    """entitlement | blocked | unavailable | internal — from a lane's error
    code. Unknown codes are internal: the honest default when nothing in the
    string says what happened.

    `error_class` (RT-CIRCUITDROP) is the lane's own verdict, passed by the
    worker when it has one. It only ever widens the `unavailable` arm, for a
    code that names the hop's death in the origin's words rather than the
    proxy's: `segment fetch: ConnectionError: ('Connection aborted.',
    ConnectionResetError(10054, ...))` carries no PROXY_HINTS phrase at all, so
    before this the ledger read it as `internal` and charged the lane for a
    circuit that died under it.
    """
    low = str(code or "").lower()
    # RT-LANEBLAME: the class column is the lane's own verdict and was being
    # read for proxy-down by equality only, never for hub-offline. Measured
    # 2026-12-16 on the live table: **0 of 31** hub-offline rows have the string
    # "hub-offline" anywhere in their code — the code is the transport's words
    # (`segment fetch: ConnectionError: SOCKSHTTPSConnectionPool(host=...)`,
    # `ProxyError`, `yt-dlp-exit-1`, even `http-410`) — so the
    # `"hub-offline" in low` arm below could never fire and 31 rows were filed
    # against the lane that was merely first to notice the road was down.
    klass = str(error_class or "").lower()
    if any(hint in low for hint in DEAD_LINK_HINTS):
        return "unavailable"
    if any(hint in low for hint in ENTITLEMENT_HINTS):
        return "entitlement"
    if any(hint in low for hint in BLOCKED_HINTS):
        return "blocked"
    if ("hub-offline" in low or "http-5" in low
            or klass in ("hub-offline", "proxy-down")):
        return "unavailable"
    if any(hint in low for hint in PROXY_HINTS):
        return "unavailable"
    return "internal"


# RT-LANEAAGE: the one status the ledger stamps WITHOUT moving the fail counter.
# app.py files an outcome with `counts_fail=status != "unavailable"` at both call
# sites, so "unavailable" is the only stamp that is written and not charged. This
# constant is the mirror of that rule for READERS — it exists because the stamp
# and the counter answer different questions and only one of them is dated:
# measured 2026-12-16 on the live table, `cdn.gff.network/Lane2Direct` sat at
# 37ok/162fail/unavailable with its `ts` refreshed 4 minutes earlier, while its
# attempt trail dated the last CHARGED fail at 3.1h — 136 attempt rows for that
# pair, of which 2 classify as charged. So "the row was written 4 minutes ago" is
# true and "the lane failed 4 minutes ago" would be false: traffic keeps
# refreshing `ts` with exonerated hop deaths, which is RT-LANEDOOR's mechanism
# (the seven-day TTL never ages such a record out) seen from the read side.
UNCHARGED_STATUS = "unavailable"


def status_charges(status) -> bool:
    """False only for the stamp the writer files without charging the lane.

    A missing or unknown status counts as charging: nothing in the row proves the
    run was exonerated, and a reader should not be told a punishment was not
    earned on the strength of a blank field.
    """
    return str(status or "").strip().lower() != UNCHARGED_STATUS


def fresh_memory(per_host: dict, *, now: float | None = None) -> dict:
    """The memory with expired records dropped. Records that are not dicts go
    with them — a corrupt row is not a lane to learn from."""
    now = time.time() if now is None else now
    fresh = {}
    for lane, record in (per_host or {}).items():
        if not isinstance(record, dict):
            continue
        try:
            ts = float(record.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        if now - ts < MEMORY_TTL_SEC:
            fresh[lane] = record
    return fresh


def counts(record: dict) -> tuple[int, int]:
    try:
        return int(record.get("ok") or 0), int(record.get("fail") or 0)
    except (TypeError, ValueError):
        return 0, 0


# RT-LANESTATE: one word for what the ledger says about one lane on one host.
# The dispatcher already computes this implicitly inside lane_order, and no
# surface said it out loud: `hub lanes` printed "37ok/153fail/internal" and left
# the operator to know that DEMOTE_AFTER is 3 and that a fail count over it is a
# streak, not a total. demoted is checked FIRST, matching lane_order exactly: a
# lane with ok=37 and fail=153 is in that function's `back` list and not its
# `good` one, so a state that read "proven" there would disagree with the order
# the hub is about to act on.
def lane_state(record) -> str:
    """proven | demoted | seen, or "" for something that is not a record."""
    if not isinstance(record, dict):
        return ""
    ok_n, fail_n = counts(record)
    if fail_n >= DEMOTE_AFTER:
        return "demoted"
    if ok_n > 0:
        return "proven"
    return "seen"


def demoted_only(per_host: dict) -> bool:
    """True when every lane this host's memory holds is demoted. That is the
    state where the demotion cannot do any work: lane_order moves a demoted lane
    to the back of the candidate list, and with one candidate the back is the
    front. The hub still runs the item there — correct, and worth saying."""
    states = [lane_state(record) for record in (per_host or {}).values()]
    states = [state for state in states if state]
    return bool(states) and all(state == "demoted" for state in states)


def plain_streak_outlived(per_host: dict, *, plain: str = PLAIN_LANE) -> bool:
    """True when another lane has been delivering this host SINCE the plain
    lane's last failure, which is the state where a demotion streak stops being
    evidence and becomes a label.

    RT-LANEDOOR. The exit RT-PROBE added could not be reached on the corpus's
    main host. Measured 2026-12-16 from a snapshot of the live ledger:
    `cdn.gff.network` held `Lane2Direct ok=37 fail=160` (demoted),
    `Lane3Advanced ok=0 fail=3` and `Lane3Widepipe ok=113 fail=0`, whose last
    success is 974 s NEWER than the plain lane's last outcome. The promotion gate
    (app.py) sends items to the advanced lane only while it is worthwhile —
    `ok > 0 or fail < DEMOTE_AFTER` — and that row has spent its three probes
    without a success, so advanced is disqualified, so the only call to
    `reset_lane_fail` never runs, so the plain lane stays demoted for as long as
    traffic keeps refreshing its `ts` and the seven-day TTL never ages it out.
    One-way door: the demotion is permanent while the host is busy, and it is
    permanent on the lane that pulled 5.9 GB of this library.

    The rule is deliberately about ordering, not about blame: a lane with
    successes and no live demotion, whose last outcome is newer than the plain
    lane's, means the host is serving media now. That does not prove the plain
    lane is good — it proves the punishment has stopped measuring anything, which
    is what an expiry is for. `reset_lane_fail` keeps `ok` and `status`, so the
    evidence survives and only the streak is cleared.
    """
    fresh = fresh_memory(per_host)
    record = fresh.get(plain)
    if not isinstance(record, dict):
        return False
    if counts(record)[1] < DEMOTE_AFTER:
        return False
    try:
        plain_ts = float(record.get("ts") or 0)
    except (TypeError, ValueError):
        return False
    for lane, other in fresh.items():
        if lane == plain or not isinstance(other, dict):
            continue
        ok_n, fail_n = counts(other)
        try:
            other_ts = float(other.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        if ok_n > 0 and fail_n < DEMOTE_AFTER and other_ts > plain_ts:
            return True
    return False


def lane_order(host: str, lanes: list, per_host: dict, *,
               now: float | None = None) -> list:
    """`lanes` in the order this host's memory says to try them: proven lanes
    to the front (most recent first), repeatedly-failing lanes to the back,
    everything else in the given order. Empty memory is exactly the given
    order — the hint never fights the default, it only reinforces evidence."""
    names = list(lanes)
    if not host or not names:
        return names
    fresh = fresh_memory(per_host, now=now)
    good = sorted(
        (lane for lane, record in fresh.items()
         if counts(record)[0] > 0 and counts(record)[1] < DEMOTE_AFTER),
        key=lambda lane: -float(fresh[lane].get("ts") or 0))
    bad = [lane for lane, record in fresh.items()
           if counts(record)[1] >= DEMOTE_AFTER]
    front = [lane for lane in good if lane in names]
    back = [lane for lane in bad if lane in names]
    rest = [lane for lane in names if lane not in front and lane not in back]
    ordered = front + rest + back
    return ordered or names