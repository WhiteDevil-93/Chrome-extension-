"""hub CLI — the verbs a bare shell can ask at 2am (RT-CLI).

Every hub route except the shell itself is bearer-gated, which is the right
answer to a shared loopback and the wrong answer for a terminal: `curl
/health` from a shell returns 403 `bad-token` — not 401; this hub answers 403
for a bad host, origin, token and nonce alike — so the operator's only working
client was the extension or the console tab. The token is not in config.json
either: precedence is `ABLIERATED_HUB_TOKEN`, then the OS credential store, then
a legacy token found on disk and migrated OUT of the file, then a fresh
generation (`__main__.py:83-95`, and a write is only saved back without the
token). RT-CLITOKEN: the CLI resolves in that same order now — until it did, it
read only the credential store, so a hub started with `ABLIERATED_HUB_TOKEN` and an
empty store answered every verb with "no token to ask with" (exit 2) while holding
that very token. So "just curl it" is not a sentence that survives contact with this hub.

Seventeen verbs, each resolving the token and the port itself, so the shell needs
nothing beyond a hub already running. Eleven only ask; six POST, and every POST
here is a deliberate write rather than a formality — `next` because a dispense
that does not mark what it handed out dispenses the same three URLs forever,
`prune` because terminal rows are the queue's memory, `retry` because a row the hub killed by not listening is still a live URL and
the terminal that counted it should be able to re-arm it, `names fix` because
the
file on disk and the name on the row have to agree, `pull` because it is the
only verb that puts new work in the library, and `lanes reset` because the
ledger's own exit — clear one lane's fail streak — had never been reachable from
anywhere a person stands. (`hub names` with no argument is
the read; only `fix` and `preview` POST.)

    hub status              health + the table-wide shape in one screen
    hub lanes [host ...]    which lanes the hub currently trusts, for the hosts it
                            just worked (the host list comes from the newest rows)
    hub lanes census [N]    the whole ledger in one ask: records, hosts, and every
                            lane the hub has demoted, worst streak first
    hub lanes reset <host> [lane]
                            hand-release one demotion: the fail streak goes to 0 and
                            ok/status/ts stay (the lane earns it back by running)
    hub tail [N] [status]   the newest N rows with their hop, one per line (default 15;
                            [status] filters, e.g. `hub tail failed` or `hub tail 5 queued`)
    hub suspect [N]         finished rows whose body is not media (manifest, image,
                            empty, stub, no signature), newest first, with the
                            table-wide census (default 15)
    hub attempts <itemId>   every try this item had, oldest first, with ms and reason
                            (<itemId> may be a fragment: `1f0a9b77` finds item-1f0a9b77)
    hub next [browser] [N]  dispense the next bounded batch (marks them presented)
    hub replay <itemId>     one card: hop, page, request stamp, and the curl that
                            repeats exactly what the hub sent
    hub bootlog [N]         the boot lines pythonw threw away
    hub routes              every route stamp, the unstamped count, egress posture
    hub prune [status ...]  clear terminal rows by status (default: expired)
    hub retry <id> [...]    re-arm dead rows back to queued; [--failed] [--expired]
    [--failed] [--expired]  sweeps the rows the hub itself names as dead, and
                            [preview] prints the rows it would move without moving them
    hub pull <url> [name]   queue one URL and let the pool run it; [name] is the
                            file stem the library gets
    hub pages [N] [worst]   the source tabs by payloads gained, or by links lost
    hub dupes [N]           the URLs pulled more than once, worst first, with what
                            it cost (bytes) and where the copies landed
    hub names [N] [fix]     the landed-name audit; `preview`/`fix` runs the repair
    hub throughput [host]   per-host rate from the rows the worker already timed
    hub probe <url> [sec]   one request from the hub's own exit: status, what
                            the origin declares, and which hop answered

They deliberately do NOT go through the browser or the extension: the point is
to ask the running hub a question when the browser is the thing you are trying
not to touch. Exit codes are stable — 0 answered, 2 the hub refused or there was
no token to ask with, 4 nothing is listening, 6 the arguments were wrong —
because a verb you cannot test from a script is a print statement.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Iterable, List, Optional, Tuple

from hub.__main__ import HUB_TOKEN_SERVICE, HUB_TOKEN_ACCOUNT, _keychain_get, load_config
from hub import disk as hub_disk
from hub import lane_memory
from hub.hostnames import host_of
from hub.db import TERMINAL_STATUSES
from hub.protocol import ItemState, lane_label

DEFAULT_PORT = 18790
VERBS = ("status", "lanes", "tail", "suspect", "attempts", "next", "replay",
         "bootlog", "routes", "prune", "retry", "pull", "pages", "dupes", "names",
         "throughput", "probe")
# RT-HELPVERBS: one measured argument shape per verb, so `hub help` is a manual
# rather than a word list. Measured before this existed: `hub help` printed 16
# verbs and no arguments at all, while the dispatch behind them accepted twelve
# distinct shapes — and `hub status` (as of RT-STATUSLANES) points the operator at
# `hub lanes census`, a sub-verb that help had never once mentioned. Every shape
# below is read off the parse in `run`, not invented: `lanes` takes
# `census|all` or `reset <host> [lane]` or a host list; `next` takes a browser word
# out of BROWSER_WORDS plus a 1-8 batch (the hub's own ceiling); `probe`'s second
# argument is a 1-120 second timeout; `prune` defaults to `expired`; `retry` and
# `pull` are the two verbs that already honoured `-h` and own a longer usage line.
# A test pins that this table and VERBS are the same set, which is the drift guard:
# the failure mode it prevents is a new verb that works and is never discoverable.
VERB_ARGS = (
    ("status", ""),
    ("lanes", "[census|all [N] | reset <host> [lane] | <host>...]"),
    ("tail", "[N | status] (15 rows by default)"),
    ("suspect", "[N] (15 rows by default)"),
    ("attempts", "<itemId|fragment>"),
    ("next", "[tor|onion|chrome|clearnet] [1-8]"),
    ("replay", "<itemId|fragment>"),
    ("bootlog", "[N]"),
    ("routes", ""),
    ("prune", "[status...] (expired by default)"),
    ("retry", "<itemId|fragment>... [--failed] [--expired] [preview]"),
    ("pull", "[--tor | --via host:port] <url> [name]"),
    ("pages", "[N] [worst]"),
    ("dupes", "[N] (10 URLs by default)"),
    ("names", "[N] [preview|fix]"),
    ("throughput", "[host]"),
    ("probe", "<url> [sec]"),
)
# The words that mean "tell me what I can type". retry and pull already honour
# them with a longer, verb-specific usage string; every other verb took them as an
# argument instead — measured: `hub bootlog -h` answered "is not a line count" rc 6
# and `hub lanes -h` answered "-h: no lane memory yet" rc 0, which is the same
# silence-with-a-zero-exit RT-CLIGUARD refuses to ship.
HELP_WORDS = ("-h", "--help", "help")
NEWEST_HOSTS_SCAN = 80      # rows `hub lanes` reads to find the hosts it just worked
NEWEST_HOSTS_LIMIT = 6      # distinct hosts `hub lanes` will ask about unprompted
# The words `hub tail` accepts as a row filter, straight off the state machine so the
# CLI cannot drift ahead of the schema (ItemState is what the hub writes).
TAIL_STATUSES = tuple(state.value for state in ItemState)
DRAIN_WINDOW_MIN = 60       # minutes `hub status` projects the queue over
TAIL_SCAN_LIMIT = 2000      # rows `hub tail` re-reads to sift a status itself
LEDGER_HOST_SCAN = 50       # hosts `hub lanes census` chases per host without /api/lanes
EXIT_OK = 0
EXIT_NO_TOKEN = 2
EXIT_NO_HUB = 4
EXIT_BAD_ARGS = 6


def _verb_line(verb: str) -> str:
    """One verb and its argument shape, padded so the shapes form a column.

    Used by `hub help` for every verb and by `hub <verb> -h` for one, so the two
    surfaces cannot disagree about what an argument is — the drift here is exactly
    the one that made `hub lanes census` invisible.
    """
    shape = dict(VERB_ARGS).get(verb, "")
    return f"  {str(verb).ljust(11)}{shape}".rstrip()


def _human_bytes(value) -> str:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return "?"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return "?"


def _size_column(done, total) -> str:
    """Bytes pulled with an honest denominator — RT-TAILTOTAL.

    The tail used to print one number whenever the origin never declared a
    size, so `106.1 MB` on a 400 MB pull read exactly like `106.1 MB` on a
    106.1 MB pull that had finished. Measured 2026-12-16: 485 of 608 rows carry
    no bytesTotal, so the ambiguous shape was the common case, and it was read
    wrong the first time by the person who wrote this column. `/?` is the same
    admission the console makes with RT-UNKNOWNBAR's indeterminate sweep bar;
    the glyph is ASCII because a Windows console has eaten a `·` before.

    Zero bytes with no total is not an unknown size — it is a row that has not
    started — so a queued row stays a plain `0 B` and keeps its column shape.
    """
    try:
        pulled = int(done or 0)
    except (TypeError, ValueError):
        pulled = 0
    if not total:
        return _human_bytes(pulled) if pulled <= 0 else f"{_human_bytes(pulled)}/?"
    return f"{_human_bytes(pulled)}/{_human_bytes(total)}"


# RT-TINYCOMPLETE: the tail's annotation on the file, not the row. `media` prints
# nothing because it is what every row is supposed to be, and "" prints nothing
# because the hub could not resolve the body — silence is not a verdict. Every
# other kind is a body that is green in the table and useless in the library, so
# it gets a leading `~` (ASCII: a Windows console has eaten nicer glyphs) and a
# word that says what landed instead of a video.
_LANDING_WORDS = {
    hub_disk.LANDING_STUB: "stub",
    hub_disk.LANDING_MANIFEST: "manifest",
    hub_disk.LANDING_IMAGE: "image",
    hub_disk.LANDING_EMPTY: "empty",
    hub_disk.LANDING_PAGE: "webpage",
    hub_disk.LANDING_UNKNOWN: "no-signature",
}

# RT-SUSPECTHOME: the hub can be its own origin, and when it is, the body is the
# hub's own test payload. Measured 2026-12-16 over 552 live `complete` rows: 28
# of them were fetched from 127.0.0.1 (gauntlet fixtures named `gaunt-trav-…`,
# `gaunt-dup-…` and `CON_`, each 4,096 literal X's), and those 28 rows were the
# ENTIRE `no-signature` class — the library's other 524 rows had no unknown
# bodies at all. So `hub suspect` reported 144 of 552 suspect with 28 rows in a
# bucket nobody can act on, when the library's real census is 116 of 524 in five
# named failure classes. The split is by host, never by kind, so a self-test row
# that really did land as media is excluded exactly like one that did not.
LOOPBACK_HOSTS = frozenset({"localhost", "::1", "[::1]"})


def _row_host(row: dict) -> str:
    return str(host_of(str(row.get("url") or "")) or "").lower()


def _is_self_test(row: dict) -> bool:
    host = _row_host(row)
    return host in LOOPBACK_HOSTS or host.startswith("127.")


def _landing_mark(row: dict) -> str:
    """` ~manifest` for a suspect body, "" for media and for no claim."""
    word = _LANDING_WORDS.get(str(row.get("landing") or ""))
    return f" ~{word}" if word else ""


def _landing_note(words: List[str]) -> str:
    """One clause for the footer, only over rows that actually printed."""
    if not words:
        return ""
    tallies: dict = {}
    for word in words:
        tallies[word] = tallies.get(word, 0) + 1
    parts = ", ".join(f"{count} {word}" for word, count in sorted(tallies.items()))
    return f"~{len(words)} row(s) not media ({parts}) - tilde says what landed, " \
           "the status still says the transfer finished"


def _human_ms(ms) -> str:
    """Milliseconds the way an operator reads them: 350 ms, 4s, 12m, 1h3m."""
    try:
        n = float(ms)
    except (TypeError, ValueError):
        return "?"
    if n < 1000:
        return f"{int(n)} ms"
    return _human_uptime(n / 1000.0)


def _human_clock(value) -> str:
    """Wall time for one recorded try as HH:MM:SS UTC, "" when there is no time.

    attempts.finishedAt is the bare epoch float time.time() wrote, while the item
    row's startedAt is an ISO-8601 Z string — two dialects in two adjacent tables,
    and the attempts card printed neither. Spacing is the reason to print it: "why
    did that take four tries" is answered by whether the tries ran back to back or
    an hour apart, which is the difference between an automatic retry and a
    re-queue somebody pushed. Empty rather than "?" — the column is one field on a
    line, and "?" on every row of a hub whose rows predate the column is noise.
    """
    try:
        stamp = float(value)
    except (TypeError, ValueError):
        return ""
    return time.strftime("%H:%M:%S", time.gmtime(stamp))


def _human_age(seconds) -> str:
    """An age the way a clause reads it: 40s, 4m, 3h 6m, 20h, 2d 7h, 90d.

    `_human_uptime` is the right shape for a hub that has been up since the boot
    log, and the wrong shape for an age squeezed into a bracket: it always prints
    minutes, so 49.5 hours came out as "2d 0h 30m" and the "0h" is noise nobody
    asked about. Ages over six hours drop the minutes because precision past a
    part of an hour says nothing about a punishment; days are named at all because
    the lane ledger's real ages measured 2026-12-16 ran from 4 minutes to 55 hours,
    and "20h" against "2d 7h" is what separates a live failure from a fossil. Empty
    for anything unparseable or absent, so a caller can skip the clause entirely —
    the column is NOT NULL DEFAULT 0, and fresh_memory already drops a 0 stamp as
    out of window, so an unstamped record never reaches this formatter.
    """
    try:
        n = float(seconds)
    except (TypeError, ValueError):
        return ""
    if n < 0:
        n = 0.0
    if n < 60:
        return f"{int(n)}s"
    if n < 3600:
        return f"{int(n // 60)}m"
    if n < 86400:
        hours = int(n // 3600)
        minutes = int(n % 3600 // 60)
        # A zero remainder is not a measurement. `_human_uptime` prints "1h 0m"
        # because an uptime line wants a fixed shape; a clause inside a lane line
        # does not, and "1h 0m ago" reads like a rounding bug.
        if hours >= 6 or not minutes:
            return f"{hours}h"
        return f"{hours}h {minutes}m"
    days = int(n // 86400)
    rest_hours = int(n % 86400 // 3600)
    if days >= 3 or not rest_hours:
        return f"{days}d"
    return f"{days}d {rest_hours}h"


def _lane_run_clause(record, *, now: Optional[float] = None) -> str:
    """`[last run 49h ago]` for one lane record — RT-LANEAAGE.

    The ledger's `ts` is the only date on a lane record, and the demotion line
    never printed it: `hub lanes` said `0ok/46fail/internal=demoted` and an
    operator could not tell a punishment earned in the last minute from one
    earned two days ago and never re-earned. Measured on the live ledger the same
    evening, 16 of 49 records are demoted and their `ts` ages span 4 minutes to
    55 hours — the twelve oldest are all 45h or more, which is a label, not a
    signal.

    The wording is the whole point of the helper. `ts` is stamped by
    `db.note_lane_outcome` on EVERY outcome, charged or not, so "last run" is the
    only claim it supports; saying "last fail" would be a lie on the row that
    holds the corpus's biggest streak (`cdn.gff.network/Lane2Direct 37ok/162fail`,
    `ts` four minutes old, its last charged fail 3.1h back). When that last run
    was an exonerated one — `lane_memory.status_charges` — the clause says
    `not counted`, because the counter demonstrably did not move there.

    Empty when the record is not a record or carries no usable stamp, so a hub
    whose rows predate the column prints the line exactly as it used to.
    """
    if not isinstance(record, dict):
        return ""
    try:
        stamp = float(record.get("ts") or 0)
    except (TypeError, ValueError):
        return ""
    if stamp <= 0:
        return ""
    age = _human_age((time.time() if now is None else float(now)) - stamp)
    if not age:
        return ""
    if lane_memory.status_charges(record.get("status")):
        return f"[last run {age} ago]"
    return f"[last run {age} ago - not counted]"


# Printed once per verb output, not once per line, for the same reason the census
# prints its rule once: the words only mean something alongside a number they
# qualify, and repeating them under every host makes the line unreadable.
_LANE_RUN_LEGEND = ("  [last run X ago] is when that lane last ran for the host - "
                    "not the age of the streak. [not counted] means that run was a "
                    "dead hop or a hub death, so the fail counter did not move "
                    "there.")


def _row_error(row, dash: str = "-") -> str:
    """The error fields explain a status. On a complete row they are a scar.

    Measured on the live hub 2026-12-16: **35 of 430** `complete` rows still carry
    an errorClass — 31 `bad-request/http-416`, 3 `engine-missing/'no widepipe engine
    configured for video/*'`, 1 `hub-offline/'interrupted: hub stopped'` — and every
    one has an `updated_at` on 2026-12-14, the day `jobs.complete_item` started
    clearing both fields. Nothing rewrites a complete row, so the residue is
    permanent (`retention_days 0` on this hub), and it rendered as a green row
    labelled "no widepipe engine configured" and a row claiming to be both complete
    and interrupted. The scar is the only surviving trace for those rows — the
    `attempts` trail postdates them — so the fields stay in the database and the
    reading rule changes instead: a finished row's history belongs to the trail
    (`hub attempts`), and the chip is reserved for the status it still explains.
    """
    if str((row or {}).get("status") or "") == "complete":
        return ""
    error_class, error_code = row.get("errorClass"), row.get("errorCode")
    if not (error_class or error_code):
        return ""
    return f"{error_class or dash}/{error_code or dash}"


def _route_audit_clause(audit) -> str:
    """, of which 426 pulled bytes (18.4 GB) — how much the missing stamps cost.

    RT-ROUTE-AUDIT. `N unstamped` on its own is a count of silence, not a gap in the
    audit: a `queued` row that was cancelled before it started never touched the
    network, so its blank route proves nothing. The rows that matter are the ones that
    moved bytes with no hop recorded — measured 2026-12-16, 426 of 557 rows and
    18.4 GB of the table's 18.5 GB. Empty string when the hub predates the field
    (`/api/summary` from an older process) or when there is nothing to say, so the
    caller keeps the sentence it already had.
    """
    if not isinstance(audit, dict) or not audit:
        return ""
    moved = int(audit.get("movedUnstamped") or 0)
    if not moved:
        stamped = int(audit.get("stamped") or 0)
        return (", every row that pulled bytes has a hop" if stamped else "")
    clause = f", of which {moved} pulled bytes"
    bytes_moved = int(audit.get("bytesUnstamped") or 0)
    if bytes_moved:
        clause += f" ({_human_bytes(bytes_moved)})"
    # RT-RECENTHOP: the lifetime figure above is mostly older than the stamp being
    # audited, so it can never go green. The window says whether the hub is
    # recording hops NOW, which is the only version of the question the operator
    # can act on. Absent field (an older /api/summary) keeps the old sentence.
    recent_moved = int(audit.get("recentMoved") or 0)
    if recent_moved:
        recent_unstamped = max(0, recent_moved - int(audit.get("recentStamped") or 0))
        clause += (f"  |  last {recent_moved} moving rows: "
                   + ("every one stamped" if not recent_unstamped
                      else f"{recent_unstamped} unstamped"))
    return clause


def _unproxied_line(audit) -> str:
    """One line naming the attributed bytes that cannot prove they rode the exit.

    RT-EGRESS-TRUTH. `hops engine 15, tor:9055 8` reads like two exits being used.
    It is not two exits: `engine` is the word lane3_widepipe stamps for a run whose
    bytes came from a child process plus a segment downloader, and only one of those
    is provably proxied — `widepipe_segments.py` imports `_proxies_for` and passes
    `proxies=` to `requests.get` (widepipe_segments.py:387-393), while the hub
    spawned the widepipe child with no `WIDEPIPE_SOCKS_PROXY` at all, so widepipe's
    own requests took `direct` for a clearnet host and an `.onion` manifest was a
    named refusal (`resolve_route` rule 3). This file's own RT-ROUTE comment claimed
    the segment module had "zero proxy references", which the line numbers above
    contradict — the stale comment is why the leak was invisible. `home` and `direct`
    are the plain lane's words for the same disclosure. Measured 2026-12-16 with
    hidden_pull ON: `engine` 15 rows / 1,322,697,054 bytes against
    `socks5h://127.0.0.1:9055` 8 rows / 991,017 bytes — 99.93 % of the attributed
    bytes sit on a hop that cannot say which network carried them, while the status
    line read `(hidden)`. The wording is therefore **"no exit proof"**, not "never
    touched the exit": for an `engine` row some bytes certainly did ride it, and the
    database cannot say how many. Empty string when nothing qualifies or the hub
    predates the field.
    """
    if not isinstance(audit, dict) or not audit:
        return ""
    rows = int(audit.get("rowsUnproxied") or 0)
    if not rows:
        return ""
    bytes_unproxied = int(audit.get("bytesUnproxied") or 0)
    size = _human_bytes(bytes_unproxied) if bytes_unproxied else "0 B"
    # RT-RECENTHOP: the causal clause used to be stated in the present tense —
    # "the widepipe child gets no WIDEPIPE_SOCKS_PROXY" — while `widepipe_env`
    # (lane3_widepipe.py:112-133) has since handed that child the exit. The row
    # count was still 56 because it counts history, so the line accused a fix that
    # had already landed and the operator could not see it work. When the recent
    # window is available it carries the verdict; the mechanism is only named when
    # live rows still qualify.
    recent_moved = int(audit.get("recentMoved") or 0)
    recent_unproxied = int(audit.get("recentUnproxied") or 0)
    if recent_moved and not recent_unproxied:
        tail = f"- none of the last {recent_moved} moving rows"
    elif recent_moved:
        tail = f"- {recent_unproxied} of the last {recent_moved} moving rows still do"
    else:
        tail = "- the widepipe child gets no WIDEPIPE_SOCKS_PROXY"
    return (f"unproxied  {size} on {rows} row(s) rides a hop with no exit proof "
            f"(engine/home/bypassed) {tail}")


# Only a socks scheme is a Tor hop on this hub: that is what Tor exposes and
# what config.json's socks_proxy holds. An http proxy in front of it is a
# different hop and must not borrow the word.
_HOP_TOR_SCHEMES = ("socks5h", "socks5", "socks4a", "socks4", "socks")


def _hop_word(route) -> str:
    """One ASCII word for a route value, for the status tally.

    The stored value is the literal proxy URL, which is two hops of noise on a
    terminal line; what distinguishes two exits on one machine is the port, so
    that is what survives. Unknown values pass through rather than becoming
    'home' by default — a word the CLI invents is a claim the hub did not make.

    RT-HOPWORD: that rule cuts both ways and the old code broke it in exactly
    one place - anything unrecognised was answered 'tor'. An HTTP proxy, a
    Privoxy on SOCKS or a unix socket then read as a Tor hop, which is the one
    word an operator reads as 'the hub was hidden'. So: a socks scheme is tor,
    any other value with a port keeps its own scheme (or 'proxy') plus the
    port, and anything else is printed as stored, capped so a long value cannot
    wreck the tally line.
    """
    name = str(route or "").strip()
    if not name:
        return "?"
    if name == "home":
        return "home"
    if name == "direct":
        return "bypassed"
    if name == "engine":
        return "engine"
    scheme, sep, rest = name.partition("://")
    host = rest if sep else name
    port = re.search(r":(\d+)/?$", host)
    if not sep:
        return f"proxy:{port.group(1)}" if port else name[:24]
    scheme = scheme.lower()
    if scheme in _HOP_TOR_SCHEMES:
        return f"tor:{port.group(1)}" if port else "tor"
    return f"{scheme[:12]}:{port.group(1)}" if port else name[:24]


def _human_uptime(seconds) -> str:
    try:
        s = int(float(seconds))
    except (TypeError, ValueError):
        return "?"
    days, s = divmod(s, 86400)
    hours, s = divmod(s, 3600)
    minutes, secs = divmod(s, 60)
    parts = []
    if days:
        parts.append(f"{days}d")
    if hours or days:
        parts.append(f"{hours}h")
    parts.append(f"{minutes}m")
    if not days and not hours:
        parts.append(f"{secs}s")
    return " ".join(parts)


def get(base: str, token: Optional[str], path: str, timeout: float = 8.0) -> Tuple[int, dict]:
    """One GET. Returns (status, body) — body is {} when the answer was not JSON.

    Never raises for a dead hub: the caller is a terminal, and the difference
    between "404, this hub predates the route" and "nothing is listening" is the
    difference between two different operator actions.
    """
    request = urllib.request.Request(
        f"{base}{path}",
        headers={"authorization": f"Bearer {token}"} if token else {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            status = response.status
    except urllib.error.HTTPError as exc:      # 4xx/5xx still carry a body
        raw, status = exc.read(), exc.code
    except (urllib.error.URLError, OSError):
        return 0, {}
    try:
        return status, json.loads(raw.decode("utf-8") or "{}")
    except (ValueError, UnicodeDecodeError):
        return status, {}


def resolve_base(port: Optional[int] = None, config_path=None) -> str:
    """The port the hub actually won, from config.json, falling back to 18790."""
    if port:
        return f"http://127.0.0.1:{port}"
    try:
        cfg = load_config(config_path) if config_path else load_config(_default_config())
        return f"http://127.0.0.1:{int(cfg.get('port') or DEFAULT_PORT)}"
    except Exception:
        return f"http://127.0.0.1:{DEFAULT_PORT}"


def _default_config():
    from pathlib import Path
    return Path(__file__).resolve().parent.parent / "config.json"


def client_token(environ=None) -> Optional[str]:
    """The token this process should ask with — RT-CLITOKEN.

    The hub resolves its own token as `ABLIERATED_HUB_TOKEN` > credential store >
    a legacy on-disk token > fresh generation (`__main__.py:85`), and the CLI used
    to read only the second of those (`token = _keychain_get()`). Measured
    2026-12-16 with the env var set and the credential store empty: every verb
    answered `hub: no token to ask with (credential store empty - ablierated-hub/token)`
    and exited 2, against a hub that was holding that very env token and would have
    accepted it. The failure mode that is worse than the loud one is a store holding
    an OLDER token: the CLI presented it and reported `refused (bad-token)` — a
    sentence about the operator's credential, when the credential it should have
    used was sitting in the environment all along. Same class as the hub's own
    launcher gap recorded in `_effective_proxy`.

    The on-disk source is deliberately absent: `load_config` pops the legacy key and
    the write at `__main__.py:214` saves `on_disk` without it, so config.json on this
    machine carries no `token` key at all (measured: 12 keys, none of them token).
    """
    env = environ if environ is not None else os.environ
    return (env.get("ABLIERATED_HUB_TOKEN") or "").strip() or _keychain_get()


def newest_hosts(base: str, token: Optional[str],
                 limit: int = NEWEST_HOSTS_LIMIT) -> Optional[List[str]]:
    """Hosts from the newest rows, newest first, deduped.

    /lane-stats answers one host at a time and there is no host index, so the
    useful default is "the hosts you were just working", not every host the hub
    has ever seen.

    Returns None when the hub did not answer at all, and [] when it answered
    with an empty table. Those are different sentences — "nothing is listening"
    and "you have not queued anything yet" — and collapsing them is how a CLI
    tells the operator to restart a hub that is fine.
    """
    # ?limit keeps the answer bounded: /api/jobs ships the whole history
    # otherwise (546 KB at 742 rows) to read six host names.
    status, rows = get(base, token, f"/api/jobs?limit={NEWEST_HOSTS_SCAN}")
    if status != 200 or not isinstance(rows, list):
        return None
    hosts: List[str] = []
    for row in rows:                    # /api/jobs is newest-first (app.py:1388)
        url = row.get("url") if isinstance(row, dict) else None
        if not url:
            continue
        host = urllib.parse.urlsplit(url).hostname
        if host and host not in hosts:
            hosts.append(host)
        if len(hosts) >= limit:
            break
    return hosts


def egress_line(health):
    """One line for what the hub will do with the next fetch's IP (RT-POSTURE).

    None when the hub did not report it — which is the migration window, not an
    error: the console and the CLI are live from disk while the running hub keeps
    its old build, and a status line that invented "home line" here would make a
    privacy claim the hub never made."""
    body = (health or {}).get("egress")
    if not isinstance(body, dict):
        return None
    socks = body.get("socksProxy") or "no SOCKS set"
    clearnet = body.get("clearnet") or "?"
    onion = body.get("onion") or "?"
    tail = "IP visible to the site" if body.get("ipExposed") else "hidden"
    leak = "  direct-fallback on" if body.get("directFallback") else ""
    return (f"egress  clearnet {clearnet}  onion {onion}  {socks}  ({tail})"
            f"{'  hidden_pull' if body.get('hiddenPull') else ''}{leak}")


def history_line(health):
    """One line for how long the history the operator is reading will survive.

    None when the hub did not report it. The sentence is short on purpose, but it
    has to carry "at boot", because a hub that runs for a month prunes nothing for
    that month and then prunes everything in one go (RT-RETAIN)."""
    body = (health or {}).get("retention")
    if not isinstance(body, dict):
        return None
    days = body.get("days")
    bits = []
    if not days:
        bits.append("history  rows kept - retention_days 0, nothing is pruned")
    else:
        bits.append(f"history  terminal rows older than {days}d pruned at boot")
    if body.get("keepFailedParts"):
        bits.append("failed .part files kept")
    return "  ".join(bits)


def _lanes_line(base: str, token: Optional[str]) -> str:
    """`lanes  49 record(s) over 37 host(s) - 16 demoted, 24 proven, 9 seen` — RT-STATUSLANES.

    The lane ledger is the only part of this hub that changes what the hub DOES
    rather than what it recorded: a demoted lane moves to the back of the
    candidate list, so what is demoted decides which road today's media arrives
    on. Measured live 2026-12-16 — 49 records over 37 hosts, 16 demoted — and
    `hub status` printed nothing of it. The one surface that did, `hub lanes
    census`, is a verb the operator has to know to ask for.

    One extra round trip, and it is worth naming the cost: `/api/lanes` answers
    the whole ledger in one reply (the per-host `/lane-stats` would need one
    request per host), and `verb_status` already makes two. The request is only
    made after `/api/summary` answered, so a hub too old for the summary is not
    asked a third question behind it.

    Empty string, not a complaint, for an old hub: the running build answers this
    GET with 405 (measured), and a status screen that nags about a restart on
    every absent surface reads as failure. The `lanes` verb still says it loudly.
    An EMPTY ledger does print — "asked and learned nothing" is a different fact
    from "could not ask", and collapsing them is how a fresh hub looks broken.
    """
    status, body = get(base, token, "/api/lanes")
    if status != 200 or not isinstance(body, dict):
        return ""
    records = int(body.get("records") or 0)
    if not records:
        return "lanes   nothing recorded yet - the ledger fills as pulls finish"
    census = body.get("census") or {}
    tally = ", ".join(f"{int(census.get(state) or 0)} {state}"
                      for state in ("demoted", "proven", "seen")
                      if census.get(state))
    line = (f"lanes   {records} record(s) over {int(body.get('hosts') or 0)} host(s)"
            + (f" - {tally}" if tally else ""))
    # The census counts only the hosts the reply carried, so a list that stopped
    # has to say so or the operator reads a partial ledger as the whole one.
    if body.get("truncated"):
        line += (f"  [{body.get('allHosts')} hosts in the ledger, newest "
                 f"{body.get('hosts')} typed]")
    if int(census.get("demoted") or 0):
        line += "  (hub lanes census)"
    return line


def _iso_epoch(value) -> Optional[float]:
    """Hub stamps are `2026-12-16T13:08:31Z` — UTC, second resolution.

    None for a missing or malformed stamp: a row with an unreadable clock must
    not silently count into a rate, and it must not raise in a status screen.
    """
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.strptime(value.strip(), "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None
    return stamp.replace(tzinfo=timezone.utc).timestamp()


def drain_line(base: str, token: Optional[str], queued: int, out,
               *, window_min: int = DRAIN_WINDOW_MIN,
               now_epoch: Optional[float] = None) -> None:
    """RT-DRAIN: how long the queue takes, from what the hub actually retired.

    app.py names the formula — "roughly rank/width x mean service time" — as the
    reason the pool width matters at all, and nothing on the screen ever computed
    it. Measured live 2026-12-16, the service-time version is fiction on this
    corpus: 21 queued, width 4, median pull 19.4 s over the last 50 rows projects
    **1.7 min**, while the oldest queued row had already waited **17.6 min**. Two
    reasons, both measured: a service time says nothing about arrival pressure
    (this hub retired 97 URL(s) in 60 min and took on 113, so the queue grows
    while every individual pull is quick), and the median is 13x smaller than the
    mean (19.4 s against 262.4 s) because a 300 MB segment pull and a 4 KB
    thumbnail share one column — so a mean-based ETA is worse still.

    So project from the observed RETIREMENT rate over a fixed wall window, count a
    row retired on any terminal status (`db.TERMINAL_STATUSES` — a row leaves the
    queue when it dies, not only when it succeeds; 44 of the 97 in that hour died
    on a dead link), and print arrivals against it so the projection cannot be
    read as a promise. One extra round trip and it is bounded: `/api/jobs` is the
    lean list (546 KB at 742 rows by app.py's own measurement, 243 ms on
    loopback), it is asked only when something is actually queued, and it is the
    fourth trip behind `/health`, `/api/summary` and `/api/lanes`.
    """
    status, rows = get(base, token, "/api/jobs")
    if status != 200 or not isinstance(rows, list) or not rows:
        return
    now = time.time() if now_epoch is None else float(now_epoch)
    cut = now - window_min * 60
    # 60 s of slack: the CLI and the hub are the same box under the ration, but a
    # stamp slightly ahead of the CLI's clock is not a reason to drop the row.
    horizon = now + 60
    retired = 0
    arrived = 0
    for row in rows:
        if not isinstance(row, dict):
            continue
        created = _iso_epoch(row.get("createdAt"))
        if created is not None and created >= cut:
            arrived += 1
        updated = _iso_epoch(row.get("updatedAt"))
        if (row.get("status") in TERMINAL_STATUSES and updated is not None
                and cut <= updated <= horizon):
            retired += 1
    if not retired:
        out(f"drain  nothing retired in the last {window_min} min - no rate to "
            f"project the {queued} queued URL from")
        return
    per_min = retired / float(window_min)
    trend = f"{retired} retired, {arrived} arrived in {window_min} min"
    if arrived > retired:
        trend += " - the queue is growing"
    # queued/per_min is MINUTES and _human_uptime takes seconds.
    out(f"drain  ~{_human_uptime(60.0 * queued / per_min)} for {queued} queued URL at "
        f"{per_min:.2f}/min ({trend})")


def verb_status(base: str, token: Optional[str], out) -> int:
    health_status, health = get(base, token, "/health")
    if health_status == 0:
        out("hub: not listening")
        return EXIT_NO_HUB
    if health_status in (401, 403):
        out(f"hub: refused ({health.get('code') or health_status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    out(f"hub {health.get('status', '?')}  v{health.get('version', '?')}  "
        f"port {health.get('port', '?')}  up {_human_uptime(health.get('uptime'))}  "
        f"instance {health.get('instance', '?')}")
    # Printed before /api/summary and independent of it: the hub running on this
    # machine has no /api/summary at all, and the hops tally that would otherwise
    # answer the privacy question lives behind that route.
    posture = egress_line(health)
    out(posture if posture
        else "egress  hub did not report - restart it onto the current build")
    history = history_line(health)
    out(history if history
        else "history  hub did not report a retention policy - restart it")
    summary_status, summary = get(base, token, "/api/summary")
    if summary_status == 200 and isinstance(summary, dict) and summary:
        # RT-BUILDTAG: every count on this screen outlives the build that printed
        # it, and that has cost three false findings in one day — `startedAt`
        # missing on 544 rows, `route` missing on 471 rows / 17.5 GB, and seven
        # `hub-offline/http-410` rows, each of which looked like a live defect and
        # was a row the previous build wrote. One line gives every other line its
        # denominator, and it prints only when the hub actually reports a boot.
        boot_at = summary.get("bootAt")
        since_boot = summary.get("rowsSinceBoot")
        if boot_at and since_boot is not None:
            # RT-BUILDDENOM: the denominator is parsed, not assumed. `hub status`
            # itself prints `table ?` when a hub omits `total`, and that same
            # string fed back in raised ValueError at this line (measured
            # 2026-12-16 via a stub); an omitted total used to become 0, which
            # printed "this build wrote 117 of 0 row(s); 0 predate it" - a
            # denominator that contradicts its own numerator. No usable total, no
            # line: an unmeasured denominator earns silence, not a zero.
            try:
                table_total = int(summary.get("total"))
            except (TypeError, ValueError):
                table_total = None
            if table_total is not None:
                out(f"build   booted {boot_at} - this build wrote {int(since_boot)} "
                    f"of {table_total} row(s); "
                    f"{max(0, table_total - int(since_boot))} predate it")
        counts = summary.get("statusCounts") or {}
        order = ["queued", "connecting", "downloading", "resuming", "paused",
                 "complete", "expired", "failed", "cancelled"]
        bits = [f"{counts[name]} {name}" for name in order if counts.get(name)]
        bits += [f"{count} {name}" for name, count in counts.items()
                 if name not in order and count]
        out(f"table {summary.get('total', '?')}: " + (", ".join(bits) or "empty"))
        backlog = summary.get("activeBacklog")
        to_present = summary.get("toPresent")
        at_browser = summary.get("atBrowser")
        # RT-BACKLOGSPLIT: `backlog` is not the queue. db.ACTIVE_BACKLOG_STATUSES
        # is queued+connecting+downloading+resuming, so on the live hub `table 795:
        # 4 queued` printed two lines above `backlog 8` with nothing to reconcile
        # them — and the operator's standing ask is that the queued tally BE the
        # number of URLs waiting. The arithmetic was always right; the word
        # overstated it. Measured worst case in the corpus's own test: one item
        # downloading and nothing queued answered `backlog 1  to present 0  at
        # browser 0`, which reads as a queue of one waiting on a browser when
        # nothing was waiting at all. The clause therefore appears whenever
        # anything is MOVING, and stays away when backlog equals the queue, so the
        # line grows only when it is ambiguous. The two numbers are printed even
        # when they do not add up to the backlog, because a discrepancy the
        # operator can see beats a definition the operator has to trust.
        waiting = int(counts.get("queued") or 0)
        moving = sum(int(counts.get(name) or 0)
                     for name in ("connecting", "downloading", "resuming"))
        split = f" ({waiting} queued, {moving} moving)" if backlog and moving else ""
        # RT-DISPENSED: `to present` and `at browser` are a split of the queued
        # rows, not three independent meters, and until a browser actually calls
        # /next the split is degenerate — every queued URL is unpresented, so
        # `to present` repeats `backlog` and `at browser` is a permanent 0 that
        # reads as "the browser is free" instead of "no browser has ever asked".
        # Measured 2026-12-16 over 656 rows: exactly 1 has ever carried presentedAt,
        # and that
        # one has since gone terminal, so `at browser 0` has never once been a
        # measurement on this hub. Print the triple only when it splits;
        # otherwise say which side is empty and name the lever.
        if not backlog:
            out("backlog 0  nothing queued, nothing in flight")
        elif at_browser == 0 and to_present == backlog:
            out(f"backlog {backlog}{split}  none of it handed to a browser yet "
                f"(hub next starts the dispense)")
        else:
            out(f"backlog {backlog}{split}  to present {to_present if to_present is not None else '?'}  "
                f"at browser {at_browser if at_browser is not None else '?'}")
        # RT-POOLLINE: the pump's width was printed by exactly one branch of one
        # line, and only when saturation was already provable. Measured live
        # 2026-12-16: `waiting  10 URL(s) queued behind a full worker pool (4 of 4
        # busy)`. Free one thread and the same hub answers `waiting  oldest URL no
        # browser has opened: 9m 49s` — no width anywhere on the screen. That is
        # the number the operator's own experiment was about (RT-WIDENESS: "try 2
        # then 4" via ABL_HUB_MAX_WORKERS, clamped 1..8 in app.py:_max_workers_from_env),
        # and it was visible only while the answer was already obvious; verifying a
        # restart meant recalling a GET. The line is unconditional on any hub that
        # reports the width, and `busy` is the hub's own in-flight set
        # (db.ACTIVE_BACKLOG_STATUSES minus queued; the same three names
        # db.py:2775 selects), not `downloading` alone. Measured: connecting and
        # resuming have NO writer in this build — grep for CONNECTING/RESUMING
        # outside their protocol.py declarations returns nothing, and 0 of 813 rows
        # carry either — so today the number is identical and the shared
        # definition only closes the trap.
        try:
            width = int(summary.get("maxWorkers"))
        except (TypeError, ValueError):
            width = None
        busy = moving
        # One definition of "full", used by both lines: the pool line and the
        # waiting line must never disagree about it.
        full = width is not None and busy >= width
        if width is not None:
            source = summary.get("workersSource")
            pool = (f"pool   {width} wide"
                    + (f" ({source})" if source else "")
                    + f"  {busy} busy")
            if full and waiting:
                pool += "  - full, the queue waits here"
            out(pool)
        if waiting:
            drain_line(base, token, waiting, out)
        # RT-WAITCLOCK: RT-POOLLINE and RT-DRAIN each added a line, and the screen
        # then said the same two things twice. Measured live 2026-12-16, fifteen
        # lines:
        #     pool   4 wide  4 busy  - full, the queue waits here
        #     waiting  8 URL(s) queued behind a full worker pool (4 of 4 busy): oldest 2m 39s
        # — "full" twice, the width twice (`4 busy` then `4 of 4 busy`), and the
        # queued count `8` four times (table, backlog split, drain, waiting). One
        # line, one claim: the pool line owns width, busy and WHO holds the queue,
        # the drain line owns the projection and its subject, and this line now
        # owns the clock alone. RT-WAITLINE's defect stays fixed by the same
        # invariant, just expressed across two lines instead of one — a browser is
        # blamed only when the pool is provably not the cause, and an older hub
        # with no width lands in that branch too, so it is never lectured about a
        # pool its own build cannot measure.
        age = summary.get("oldestUnpresentedAgeSec")
        if age is not None:
            waited = f"waiting  oldest queued URL {_human_uptime(age)}"
            out(waited if full else f"{waited} - no browser has opened it")
        # RT-EXPIREWHERE: the dead-link tally answers the only question worth
        # asking about a queue behind a full pool — did waiting kill any of them?
        # The suffix is printed only when nothing died in the queue, because
        # that is the case where widening the pool buys nothing. An older hub
        # sends no `expiry` and gets no line, rather than a line about a number
        # it never measured.
        expiry = summary.get("expiry")
        # RT-DEADTOLL: two more things the number had to be told with. (1) The
        # tally used to be `COUNT(*) WHERE status='expired'`, and on the live
        # table that read 45 while 56 links had actually been answered Gone — 11
        # of them filed `failed` by writers that were fixed on 2026-12-14, so the
        # screen under-reported the dead-link toll by 20 % and said nothing about
        # it. (2) `0 while still queued` was read as "waiting killed none of them"
        # and used to clear the pool width, but `startedAt`/`durationMs` are
        # present on exactly the same rows -- 120 of 656 on 2026-12-16, and the pairing
        # is the invariant while the count is not -- so a row with neither
        # carries no evidence either way; all 11 of the extra rows are like that.
        # They are printed as a third clause instead of being folded into the
        # second, because folding them would assert what the row cannot support.
        expired = int((expiry or {}).get("expired") or 0) if isinstance(expiry, dict) else 0
        elsewhere = int(expiry.get("filedElsewhere") or 0) if isinstance(expiry, dict) else 0
        if isinstance(expiry, dict) and (expired or elsewhere):
            after = int(expiry.get("afterStart") or 0)
            in_queue = int(expiry.get("whileQueued") or 0)
            dead = int(expiry.get("dead") or 0) or expired
            unwitnessed = int(expiry.get("unwitnessed") or 0)
            # RT-EXPIREDIALECT: presence is the gate, not the value. A hub built
            # before RT-DEADTOLL sends three keys, so `unwitnessed` reads zero from
            # absence — measured live 2026-12-16 as {expired, afterStart,
            # whileQueued} — and that zero was being used as a measurement. A dark
            # row can only be excluded by a hub that counted them.
            dark_counted = "unwitnessed" in expiry
            # One decision for the tail, in order of who is doing the killing: a
            # queued death is proven, so the pool is on notice and says nothing
            # more (RT-EXPIREWHERE's settled behaviour); an unwitnessed row is not
            # proven either way, so the pool cannot be cleared on it; only a clean
            # sheet — everything claimed, nothing left waiting, nothing dark — earns
            # "a wider pool would not have saved them".
            if in_queue:
                tail = ""
            elif unwitnessed:
                tail = (f" - a wider pool is not cleared for the {unwitnessed} "
                        f"with no run stamp")
            elif after and not dark_counted:
                tail = (" - a wider pool is not cleared: "
                        "dark rows uncounted by this hub")
            elif after:
                tail = " - a wider pool would not have saved them"
            else:
                tail = ""
            out(f"expiry   {dead} dead link(s)"
                + (f" ({elsewhere} filed under another status)" if elsewhere else "")
                + f": {after} died after the pull started, "
                f"{in_queue} while still queued"
                + (f", {unwitnessed} with no run stamp" if unwitnessed else "")
                + tail)
        # RT-ROUTE: the privacy tally in one line. '(unstamped)' is kept as its
        # own bucket because a missing stamp is not evidence of the home line —
        # on the live table 1035 of 1037 rows are unstamped, and folding them
        # into 'home' would print a privacy claim the database cannot support.
        routes = summary.get("routes") or {}
        if isinstance(routes, dict) and routes:
            hops = [(name, count) for name, count in routes.items()
                    if name != "(unstamped)" and count]
            hops.sort(key=lambda pair: -pair[1])
            line = "hops   " + (", ".join(f"{_hop_word(name)} {count}"
                                          for name, count in hops[:4]) or "none stamped")
            unstamped = routes.get("(unstamped)")
            if unstamped:
                line += f"  |  {unstamped} unstamped"
                line += _route_audit_clause(summary.get("routeAudit"))
            out(line)
            unproxied = _unproxied_line(summary.get("routeAudit"))
            if unproxied:
                out(unproxied)
        # RT-STATUSLANES: the lane ledger changes what the hub DOES — a demoted
        # lane moves to the back of the candidate list — and the screen the
        # operator actually reads never mentioned it. Measured live 2026-12-16:
        # 49 records over 37 hosts with 16 of them demoted, and `hub status` said
        # not one word about any of it; only `hub lanes census`, which nobody has
        # a reason to run by default, would have shown it.
        lanes = _lanes_line(base, token)
        if lanes:
            out(lanes)
        hosts = summary.get("hosts") or {}
        parts = []
        for name in ("failed", "expired"):
            rows = hosts.get(name)
            top = rows[0] if isinstance(rows, list) and rows else None
            if isinstance(top, dict) and top.get("host"):
                parts.append(f"{name} {top['host']} x{top.get('count')}")
        if parts:
            # RT-HOSTS: the name the failure census never gave the operator. The
            # window is printed because the count is per-status over the newest
            # `hostWindow` rows, not the table: "last 1500 per status" keeps the
            # line honest on a 100k-row database.
            window = summary.get("hostWindow")
            window_note = ""
            if window:
                try:
                    total = int(summary.get("total"))
                except (TypeError, ValueError):
                    total = None
                if total is not None and int(window) >= total:
                    window_note = f"  |  census over every row ({total})"
                else:
                    window_note = f"  |  last {window} per status"
            out("hosts  " + ", ".join(parts) + window_note)
        reasons = summary.get("reasons") or []
        for row in reasons[:3]:
            out(f"  {row.get('status')} {row.get('errorClass')}"
                f"/{row.get('errorCode') or '-'} x{row.get('count')}")
    elif summary_status in (404, 405):
        # The running hub predates /api/summary; say so instead of printing a
        # blank line and letting the operator wonder whether the queue is empty.
        out("table shape: this hub has no /api/summary - restart it onto the current build")
    return EXIT_OK


def _short_page(url, width: int = 64) -> str:
    """Trim a page URL from the LEFT, because on this corpus the part that
    identifies the tab is the slug at the END of the path."""
    text = str(url or "").strip()
    if len(text) <= width:
        return text
    return "..." + text[-(width - 3):]


def verb_pages(base: str, token: Optional[str], out, limit: int = 20,
               order: str = "payloads") -> int:
    """Which pages were scraped, and how many payloads each produced.

    RT-PAGES. The operator asked, more than once, how to know which tabs got
    scraped and how many payloads came out of them. The hub has known since the
    enqueue — 560 of 636 live rows carry a `pageUrl`, over 316 pages — and no
    surface said it:
    `hosts` answers by CDN, so `failed cdn.gff.network x51` cannot tell a single
    bad page from fifty scattered ones.
    """
    status, body = get(base, token,
                       f"/pages?limit={int(limit)}&order={order}")
    if status == 0:
        out("pages: hub not listening")
        return EXIT_NO_HUB
    # RT-PAGESROUTE: the three answers are three different actions, which is how
    # every other verb already treats them. Measured live 2026-12-16 against the
    # running hub, which predates the route: `hub pages` printed
    # `pages: refused (405)` and exited 0 — "refused" reads as a token problem,
    # and exit 0 tells a script nothing went wrong. The wrong token was also
    # arriving at the same line, because pages had no 401 branch at all.
    if status in (401, 403):
        out(f"pages: refused ({body.get('code') or status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status in (404, 405):
        out("pages: this hub has no /pages - restart it onto the current build")
        return EXIT_NO_HUB
    if status != 200 or not isinstance(body, dict):
        out(f"pages: hub answered {status} ({body.get('code') or '-'})")
        return EXIT_NO_HUB
    rows = body.get("pages") or []
    if not rows:
        out("pages: nothing carries a page URL yet - the hub only knows the tab "
            "it was told about on the enqueue")
        return EXIT_OK
    if order == "dead":
        # A re-sorted list has to say what it was sorted by, or `hub pages worst`
        # is indistinguishable from `hub pages` on a screen and the operator has
        # to trust the shell history for the ordering.
        out("pages: worst first - tabs that lost the most payloads")
    for row in rows:
        # RT-PAGES-DEAD: an abort is not a loss, so it only shows when it is
        # true. On the live table 37 of the 112 zero-complete pages are
        # cancelled on every row; printing them as `dead` alone would blame the
        # hub for the operator pressing stop.
        stopped = int(row.get("cancelled") or 0)
        out(f"{int(row.get('payloads') or 0):>4} payload(s)  "
            f"{int(row.get('completed') or 0)} done / {int(row.get('dead') or 0)} dead"
            + (f" / {stopped} stopped" if stopped else "")
            + f"  {_human_bytes(int(row.get('bytes') or 0)):>8}  "
            f"{_short_page(row.get('page'))}")
    total = int(body.get("totalPages") or 0)
    if total > len(rows):
        out(f"      ... {total - len(rows)} more page(s) behind this limit "
            f"(hub pages <n> to widen it)")
    return EXIT_OK


def verb_lanes(base: str, token: Optional[str], out, hosts: Optional[Iterable[str]] = None) -> int:
    if hosts:                                   # the operator named the hosts
        names = list(hosts)
    else:
        found = newest_hosts(base, token)
        if found is None:
            out("lanes: hub not listening")
            return EXIT_NO_HUB
        names = found
    if not names:
        out("lanes: nothing in the queue to ask about - enqueue something, "
            "or name a host: hub lanes <host>")
        return EXIT_OK
    asked_any = False
    named_hosts = bool(hosts)   # RT-HELPVERBS: decides whether a typo hint is earned
    showed_age = False          # RT-LANEAAGE: the legend rides the clause, not every line
    # RT-LANEWINDOW: the host list came from the newest rows, and those rows can be
    # one burst. Measured live 2026-12-16 on hub c90c36647563: the newest 80 rows
    # held ONE distinct host, so `hub lanes` printed two lanes and stopped, while the
    # ledger held 49 records over 37 hosts and 15 of its 16 demotions were on hosts
    # the answer never mentioned. An under-filled window is the CLI's own fact, so it
    # has to say it — otherwise a one-host answer reads as "this is what the hub has
    # learned" and the operator acts on it. A window that fills the limit says
    # nothing: it is doing what it was asked and there is no silence to explain.
    window = (f"  hosts listed are the {len(names)} host(s) found in the newest "
              f"{NEWEST_HOSTS_SCAN} rows - a burst can crowd that window, so "
              "hub lanes census asks every host the ledger knows"
              if not named_hosts and len(names) < NEWEST_HOSTS_LIMIT else "")
    for host in names:
        status, body = get(base, token, f"/lane-stats?host={urllib.parse.quote(host)}")
        if status == 0:
            out("lanes: hub not listening")
            return EXIT_NO_HUB
        if status != 200:
            out(f"{host}: refused ({body.get('code') or status})")
            continue
        asked_any = True
        lanes = body.get("lanes") or {}
        if not lanes:
            # RT-HELPVERBS: `hub lanes rest` and `hub lanes bogus.com` were the
            # same answer with the same exit 0, because every unrecognised first
            # argument quietly becomes a hostname — so a misspelt sub-verb read as
            # "this host has never failed", which is a clean bill of health nobody
            # earned. Only a NAMED host gets the hint: when the names came from the
            # newest rows, an empty ledger for one of them is a fact about the
            # ledger, not a typo.
            out(f"{host}: no lane memory yet"
                + ("  (a host the ledger never saw - or a sub-verb meant? "
                   "hub lanes census | hub lanes reset <host> [lane])"
                   if named_hosts else ""))
            continue
        # Both dialects on one line: the ledger keys lanes by worker class
        # ("Lane2Direct") and the rows name them by role ("server-safe"). An
        # operator reading `hub lanes` next to `hub tail` should not need to know
        # that they are the same thing (RT-LANEFACT).
        states = body.get("states") or {}
        # RT-LANECOUNT: `ok`/`fail` count CHARGED outcomes, and RT-LANEBLAME
        # deliberately refuses to charge a hop or hub death, so the hosts with the
        # most deaths on the hub can print `0ok/0fail` and read as never tried —
        # measured 2026-12-16: 10 of 49 ledger pairs sit there, and justthegays.tv
        # alone has 15 advanced tries behind its bracket, all hub-offline. The
        # bracket appears only in that case; a lane with a nonzero counter is
        # already visibly busy and the line has a width budget.
        trail = body.get("trail") or {}

        def _count(value) -> int:
            try:
                return int(value or 0)
            except (TypeError, ValueError):
                return 0

        parts = []
        for name, state in lanes.items():
            record_state = state if isinstance(state, dict) else {}
            ok_n, fail_n = _count(record_state.get("ok")), _count(record_state.get("fail"))
            status = record_state.get("status")
            text = (f"{name}/{lane_label(name)} {ok_n}ok/{fail_n}fail"
                    f"{'/' + str(status) if status else ''}"
                    f"{'=' + states[name] if states.get(name) else ''}")
            trail_record = trail.get(name) if isinstance(trail, dict) else None
            tried = (_count(trail_record.get("tries"))
                     if isinstance(trail_record, dict) else 0)
            if tried and not (ok_n or fail_n):
                text += f" ({tried} tried - none charged)"
            # RT-LANEAAGE: only a demotion is a claim about the future — "this lane
            # is last in line" — so only a demotion has to say how long ago its
            # evidence is. A proven lane's age is not a question anybody asks.
            if states.get(name) == "demoted":
                clause = _lane_run_clause(record_state)
                if clause:
                    text += f" {clause}"
                    showed_age = True
            parts.append(text)
        line = f"{host}: " + ";  ".join(parts)
        # RT-LANESTATE: measured cdn.gff.network/Lane2Direct sat at fail=153 with
        # DEMOTE_AFTER=3 and widepipe disabled. A demotion moves a lane to the
        # back of the candidate list; with one candidate there is no back, so the
        # number keeps climbing and nothing follows. Say so, in the same place the
        # number is read, rather than letting it read as a lane getting worse.
        if body.get("demotedOnly"):
            line += "  (all demoted - no other lane recorded for this host)"
        out(line)
    if window:
        out(window)
    if showed_age:
        out(_LANE_RUN_LEGEND)
    return EXIT_OK if asked_any else EXIT_NO_TOKEN


def _census_worst(out, worst, limit: int) -> None:
    """Worst streak first, shared by both census dialects.

    A demotion that has run 160 times is not the same fact as one that has run
    three, so the list is ordered by the streak rather than by the host name; the
    age clause rides per record because `46fail` without a date reads as now.
    """
    if not worst:
        out("  no lane demoted anywhere in the ledger - every host has a lane the "
            "hub still trusts")
        return
    ordered = sorted(worst, key=lambda row: (-row[0], row[1]))
    showed_age = False
    for _streak, host, demoted, demoted_only in ordered[:max(1, int(limit))]:
        parts = []
        for lane, record in sorted(demoted, key=lambda row: -int(row[1].get("fail") or 0)):
            # RT-LANEAAGE: same clause as `hub lanes <host>`, same reason. The
            # census is the surface that lists every demotion in the ledger at
            # once, which is exactly where "46fail" needs its date attached.
            clause = _lane_run_clause(record)
            if clause:
                showed_age = True
            parts.append(
                f"{lane} {record.get('ok', 0)}ok/{record.get('fail', 0)}fail"
                f"{'/' + str(record.get('status')) if record.get('status') else ''}"
                + (f" {clause}" if clause else ""))
        out(f"  {host}  " + ";  ".join(parts)
            + ("  (nothing else recorded here - the demotion has nowhere to move "
               "the item)" if demoted_only else ""))
    if len(ordered) > max(1, int(limit)):
        out(f"  ... {len(ordered) - max(1, int(limit))} more host(s) with a demoted "
            f"lane (hub lanes <host> for one)")
    if showed_age:
        out(_LANE_RUN_LEGEND)


def _census_from_per_host(base: str, token: Optional[str], out, limit: int) -> int:
    """RT-LANECENSUSBASE: build the census from routes the running hub has.

    Measured live 2026-12-16 on hub c90c36647563: `hub lanes census` answered
    `lanes: this hub has no /api/lanes - restart it onto the current build (hub
    lanes <host> still works)` and exit 4 — the verb whose one job is "what has
    the hub learned about EVERY host" answered a restart sentence and no data,
    while the same sentence told the operator that the per-host route works. The
    ledger it wanted is 49 records over 37 hosts, and 15 of its 16 demotions sit
    on hosts that do not appear in the newest 80 rows at all (the newest 80 rows
    held ONE distinct host — a burst crowds the window `hub lanes` reads), so the
    restart was not a cosmetic wish: without a restart this operator cannot ask
    the question at all.

    Cost is named and bounded: one lean `/api/jobs` for the host list plus one
    `/lane-stats` per host (measured ~27 ms each on loopback, so the whole sweep
    is ~1 s), capped at `LEDGER_HOST_SCAN` hosts. A hub that has `/api/lanes`
    never comes here and pays nothing.
    """
    code, rows = get(base, token, f"/api/jobs?limit={TAIL_SCAN_LIMIT}")
    if code == 0:
        out("lanes: hub not listening")
        return EXIT_NO_HUB
    if code != 200 or not isinstance(rows, list) or not rows:
        # Both routes are gone: this is the sentence the verb used to always print.
        out("lanes: this hub has no /api/lanes and no readable /api/jobs - restart "
            "it onto the current build (hub lanes <host> still works)")
        return EXIT_NO_HUB
    counts: dict = {}
    for row in rows:
        host = _row_host(row) if isinstance(row, dict) else ""
        if host:
            counts[host] = counts.get(host, 0) + 1
    # Busiest hosts first: a host with one row in the window is unlikely to hold a
    # demotion worth reading, and the cap has to cut SOMETHING.
    hosts = [host for host, _ in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
            ][:LEDGER_HOST_SCAN]
    records = 0
    asked = 0
    rule: dict = {}
    census = {"demoted": 0, "proven": 0, "seen": 0}
    worst: List[tuple] = []
    for host in hosts:
        status, body = get(base, token, f"/lane-stats?host={urllib.parse.quote(host)}")
        if status != 200 or not isinstance(body, dict):
            continue
        asked += 1
        rule = body.get("rule") or rule
        lanes = body.get("lanes") or {}
        states = body.get("states") or {}
        records += len(lanes)
        for lane in lanes:
            state = str(states.get(lane) or "")
            if state in census:
                census[state] += 1
        demoted = [(lane, record) for lane, record in lanes.items()
                   if states.get(lane) == "demoted"]
        if demoted:
            streak = max(int(record.get("fail") or 0) for _, record in demoted)
            worst.append((streak, host, demoted, bool(body.get("demotedOnly"))))
    tally = ", ".join(f"{state} {census[state]}"
                      for state in ("demoted", "proven", "seen") if census.get(state))
    note = (f"  note: this hub has no /api/lanes - the census was built from {len(rows)} "
            f"row(s) of /api/jobs ({len(counts)} host(s) seen, at most "
            f"{LEDGER_HOST_SCAN} chased) and {asked} per-host /lane-stats; restart it "
            "onto the build that answers /api/lanes in one request")
    if not records:
        # An empty ledger is one sentence, not three: no demotion line on top of
        # "nothing recorded" would claim the census looked and found nothing clean.
        out("lanes  nothing recorded yet - the ledger fills as pulls finish")
        out(note)
        return EXIT_OK
    out(f"lanes  {records} record(s) over {asked} host(s) - {tally or 'no state named'}"
        f" (demote at {rule.get('demoteAfter', '?')}, "
        f"forget at {rule.get('ttlDays', '?')}d)")
    out(note)
    _census_worst(out, worst, limit)
    return EXIT_OK


def verb_lanes_census(base: str, token: Optional[str], out, limit: int = 10) -> int:
    """One request for everything the hub has learned about every host.

    RT-LANESCENSUS. `hub lanes` without arguments takes its host list from the
    newest rows, so on an idle hub it printed 2 of the 28 hosts in the ledger and
    looked like a complete answer; the demotions the operator actually needs to
    see were in the 26 it did not mention. This reads `/api/lanes` once, states
    the census, then lists only the hosts holding a demoted lane — worst streak
    first, because a demotion that has run 160 times is not the same fact as one
    that has run three.
    """
    status, body = get(base, token, "/api/lanes")
    if status == 0:
        out("lanes: hub not listening")
        return EXIT_NO_HUB
    # A hub older than this route answers an unknown path with 405, not 404. That
    # used to be the whole answer; RT-LANECENSUSBASE builds the same census from
    # the routes the old hub does have, and only falls back to the restart
    # sentence when those are gone too.
    if status in (404, 405):
        return _census_from_per_host(base, token, out, limit)
    if status != 200:
        out("lanes: the hub answered "
            f"{status}" + (f" ({body.get('code')})" if body.get("code") else ""))
        return EXIT_NO_HUB
    entries = body.get("entries") or []
    rule = body.get("rule") or {}
    census = body.get("census") or {}
    if not entries:
        out("lanes  nothing recorded yet - the ledger fills as pulls finish")
        return EXIT_OK
    tally = ", ".join(f"{state} {census[state]}"
                      for state in ("demoted", "proven", "seen")
                      if census.get(state))
    out(f"lanes  {body.get('records', 0)} record(s) over {body.get('hosts', 0)}"
        f" host(s) - {tally or 'no state named'}"
        f" (demote at {rule.get('demoteAfter', '?')},"
        f" forget at {rule.get('ttlDays', '?')}d)"
        + (f"  [{body.get('allHosts')} hosts in the ledger, newest shown]"
           if body.get("truncated") else ""))
    worst = []
    for entry in entries:
        lanes = entry.get("lanes") or {}
        states = entry.get("states") or {}
        demoted = [(lane, record) for lane, record in lanes.items()
                   if states.get(lane) == "demoted"]
        if demoted:
            streak = max(int(record.get("fail") or 0) for _, record in demoted)
            worst.append((streak, entry.get("host") or "?", demoted,
                          bool(entry.get("demotedOnly"))))
    _census_worst(out, worst, limit)
    return EXIT_OK


def verb_lanes_reset(base: str, token: Optional[str], out, host: str,
                     lane: Optional[str] = None) -> int:
    """Clear one lane's demotion for one host by hand — RT-LANERESET.

    The ledger's own exit was unreachable: `fail` only clears when a run succeeds,
    and the run that could clear it is gated behind the promotion rule the demotion
    is blocking (RT-LANEDOOR). This is the hand-brake release, and it prints the
    before/after the hub answers with, because the operator's question is what the
    clear cost — `ok`, `status` and `ts` are kept, only the streak goes.
    """
    payload = {"host": str(host).strip()}
    if lane:
        payload["lane"] = str(lane).strip()
    code, body = post(base, token, "/lane-reset", payload)
    if code == 0:
        out("lanes: hub not listening")
        return EXIT_NO_HUB
    if code in (401, 403):
        out(f"lanes: refused ({body.get('code') or code}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if code in (404, 405):
        out("lanes: this hub has no /lane-reset - restart it onto the current build")
        return EXIT_NO_HUB
    if code != 200 or not isinstance(body, dict):
        out(f"lanes: hub answered {code} "
            f"{body.get('error') or ''} {body.get('code') or body.get('detail') or ''}".strip())
        return EXIT_NO_HUB
    shown_host, shown_lane = body.get("host") or host, body.get("lane") or lane
    before, after = body.get("before") or {}, body.get("after") or {}
    if not before:
        out(f"lanes: no ledger record for {shown_host}/{shown_lane} - nothing was cleared")
        return EXIT_OK
    if not body.get("cleared"):
        # Reachable only when the streak is already zero: reset_lane_fail clears any
        # nonzero count, demotion or not, so "not demoted" would be the wrong claim
        # for a lane sitting at fail=1 or 2.
        out(f"lanes: {shown_host}/{shown_lane} has no fail streak to clear "
            f"(ok={before.get('ok')} fail={before.get('fail')})")
        return EXIT_OK
    rule = (body.get("rule") or {}).get("demoteAfter")
    out(f"lanes: {shown_host}/{shown_lane} demotion cleared "
        f"(ok={before.get('ok')} fail={before.get('fail')} -> fail={after.get('fail')})")
    out(f"  kept: status={after.get('status') or 'none'}, "
        f"ok={after.get('ok')}; {rule} fail(s) demote a lane again")
    if body.get("defaulted"):
        out(f"  note: lane defaults to {shown_lane} - name a lane to clear another one")
    return EXIT_OK


def verb_tail(base: str, token: Optional[str], out, count: int = 15,
              status: Optional[str] = None) -> int:
    """The newest N rows, optionally of ONE status (RT-TAILSTATUS).

    `status` is the row filter and `code` is the HTTP answer — they were one
    variable in the first draft of this function, which is the kind of bug a
    rename in place does not survive, so the names stay apart here.
    """
    # Bounded on purpose: pulling the whole history to print fifteen lines was
    # 546 KB at 742 rows, and a terminal at 2am should not wait for the archive.
    #
    # RT-TAILSTATUS: `?status=` is RT-CLIRETRY's filter, and the question it buys
    # here is the one `hub tail` could not ask — "the newest fifteen FAILURES",
    # because the newest fifteen rows of a table that has been idle for an hour are
    # whatever was enqueued last, not what went wrong. Same rule as the retry
    # sweep: a hub older than the filter IGNORES the parameter, so the answer is
    # checked, and the footer names the filtered population from the summary it
    # already asks for instead of implying a slice of the whole table.
    path = f"/api/jobs?limit={count}" + (f"&status={status}" if status else "")
    code, rows = get(base, token, path)
    if code == 0:
        out("tail: hub not listening")
        return EXIT_NO_HUB
    if code in (404, 405):
        out("tail: this hub has no /api/jobs - restart it onto the current build")
        return EXIT_NO_HUB
    if code != 200 or not isinstance(rows, list):
        out(f"tail: refused ({code})")
        return EXIT_NO_TOKEN
    # RT-TAILID: the id is the first column, not a footnote. `hub tail` has been
    # the documented source of the id for both `attempts` and `replay` since
    # RT-CLI, and it never printed one -- measured 2026-12-14, `hub tail 3` on
    # the live hub answered three rows you could read and not address, so the
    # chain ended in the console anyway. 41 is the median live id (`item-` plus
    # a uuid4: 551 of 656 rows were exactly that long on 2026-12-16, the longest
    # then 92). Longer ids widen the line instead of truncating, because a
    # truncated id cannot be pasted back and a column you cannot re-use.
    # RT-TAILHOP: the hop column. `route` is the stamp of the hop that actually carried
    # the bytes (RT-ROUTE) and `proxy` is the exit chosen at enqueue (RT-PROXYCOL,
    # jobs._effective_proxy), so one column has two dialects and they are not the same
    # claim. A proven stamp prints bare (`tor:9055`); a row that has not moved bytes yet
    # prints the planned exit with a trailing `?` (`tor:9055?`), because "the hub picked
    # Tor" is not "Tor carried it" — the same discipline `_row_error` applies to a
    # complete row's error scar. A row with neither prints `-`, never `home`: an unstamped
    # row is silence, not evidence of the clearnet line (RT-ROUTE's `(unstamped)` bucket).
    # An old hub answers the filtered path with the unfiltered table, because an
    # unknown query parameter is ignored rather than refused. Detect it from the
    # rows themselves — a row of another status in the reply is the proof — and
    # say it, so nobody reads a page of complete rows as "these are your failures".
    ignored_filter = bool(status) and any(
        str(row.get("status")) != status for row in rows)
    # RT-TAILSIFT: on an old hub the check above only ever SPOKE, and the rows it
    # complained about were the ones it went on to print. Measured live 2026-12-16
    # on hub c90c36647563: `hub tail failed` printed 15 rows, every one of them
    # `queued`, and no failure at all — the hub ignores `?status=` AND applies
    # `?limit=15` to the unfiltered table, so the answer is "the newest 15 rows of
    # anything". That is precisely the question this verb's own docstring says the
    # filter was bought to ask ("the newest fifteen FAILURES"), so the founding
    # purpose of `?status=` was unmet on the only hub that runs. Fix: ask again
    # without the filter, sift here, and take the newest N of the status asked
    # for. Cost is named and bounded — one extra GET of the lean table (~546 KB at
    # 742 rows measured, 243 ms on loopback), paid ONLY by a hub that ignored the
    # filter, so a restarted hub pays nothing and behaviour is unchanged.
    sifted_from = 0
    sift_note = ""
    if ignored_filter:
        code2, wide = get(base, token, f"/api/jobs?limit={TAIL_SCAN_LIMIT}")
        if code2 == 200 and isinstance(wide, list) and wide:
            matched = [row for row in wide
                       if str(row.get("status") or "") == status]
            sifted_from = len(wide)
            rows = matched[:count]
            # The rows printed now really are the status asked for, so the footer
            # may use the filtered population again.
            ignored_filter = False
    if sifted_from:
        bound = (f"the newest {TAIL_SCAN_LIMIT} rows it has"
                 if sifted_from >= TAIL_SCAN_LIMIT else f"its {sifted_from} rows")
        sift_note = (f"  note: this hub ignores ?status= - /api/jobs was read again "
                     f"without it and the newest {len(rows[:count])} {status} "
                     f"row(s) sifted out of {bound}; restart it onto the build "
                     "that filters")
    elif ignored_filter:
        sift_note = ("  note: this hub answered other statuses too, so it ignored "
                     "?status= - restart it onto the build that filters")
    unstamped = 0
    planned_only = 0
    landing_words: List[str] = []
    for row in rows[:count]:
        item_id = str(row.get("itemId") or "?")
        name = row.get("finalName") or item_id
        route, proxy = row.get("route"), row.get("proxy")
        if route:
            hop = _hop_word(route)
        elif proxy:
            hop = _hop_word(proxy) + "?"
            planned_only += 1
        else:
            hop = "-"
            unstamped += 1
        done, total = row.get("bytesDone") or 0, row.get("bytesTotal")
        size = _size_column(done, total)
        _err = _row_error(row)
        error = f" {_err}" if _err else ""
        # RT-MOVED: a row that died says "0 B" because the .part went with it, which
        # reads as "never started" next to one that died after pulling 336 MB. The
        # trail knows; say so only when the disk is empty and the trail is not.
        moved = row.get("lastAttemptBytes") or 0
        burn = f"  moved {_human_bytes(moved)}" if not done and moved > 0 else ""
        # RT-TINYCOMPLETE: the file annotation rides at the end so a long name
        # never pushes it off the same column it has always ended in.
        mark = _landing_mark(row)
        if mark:
            landing_words.append(mark[2:])
        out(f"{item_id:<41} {str(row.get('status')):<11} {hop:>9}  {size:>18}  "
            f"{str(name)[:44]}{error}{burn}{mark}")
    summary_status, summary = get(base, token, "/api/summary")
    # One clause per dialect that actually appeared, so a table of proven hops does not
    # pay for the explanation of a planned one.
    dialect = []
    if planned_only:
        dialect.append(f"{planned_only} planned, not yet proven")
    if unstamped:
        dialect.append(f"{unstamped} with no hop")
    if not rows[:count]:
        # "all proven" over an empty page is a claim about nothing.
        hop_note = "no rows to stamp"
    elif dialect:
        hop_note = "hop column - " + ", ".join(dialect)
    else:
        hop_note = "hop column all proven"
    if status and not rows[:count]:
        out(f"tail: no {status} rows in this hub")
    if summary_status == 200 and isinstance(summary, dict) and "total" in summary:
        # The denominator follows the page that was actually printed: a filtered
        # tail counts the filtered population, which is the number the operator is
        # deciding about ("202 failed, I am looking at the newest 15"). An ignored
        # filter gets the table total back, because that is what was answered.
        counts = summary.get("statusCounts") or {}
        if status and not ignored_filter:
            population = f"{counts.get(status, 0)} {status} rows"
        else:
            population = f"{summary['total']} rows in the table"
        out(f"(newest {len(rows[:count])} of {population}; "
            f"{hop_note}; bare = carried it, ? = chosen at enqueue)")
    else:
        # A hub older than /api/summary also ignores ?limit, so len(rows) here is
        # the whole table — say that instead of implying the tail was short.
        out(f"({len(rows)} rows in /api/jobs - this hub predates /api/summary; "
            f"{hop_note})")
    # Printed after whichever summary dialect answered, so the explanation of what
    # was actually shown survives a hub with no /api/summary at all.
    if sift_note:
        out(sift_note)
    # RT-TINYCOMPLETE: printed after both summary dialects so the annotation is
    # never the line that disappears when an old hub answers without /api/summary.
    landing_note = _landing_note(landing_words)
    if landing_note:
        out("  " + landing_note)
    return EXIT_OK


def verb_dupes(base: str, token: Optional[str], out, limit: int = 10) -> int:
    """RT-DUPES: which URLs has this hub already pulled, and how many times?

    Measured live 2026-12-16 on hub c90c36647563: **936 rows over 873 distinct URLs**,
    and the single most-pulled URL is
    `https://video-nss.xhcdn.com/GPwXQFdvoC8ZHva0iH6IDA==,1797084000/media=hls4/multi=256x144`
    with **sixteen `complete` rows** — one rendition, sixteen pulls, 63 duplicate rows in
    aggregate. No surface asked the question: `hub names` audits the LANDED FILE NAMES
    (and 405s on this hub), `hub suspect` audits what the bytes ARE, and neither asks
    whether the hub was simply asked twice. That question is the one the operator keeps
    paying for — the 256x144 rendition is the "120p image" complaint in queue form, and
    a repeated URL is a pull, an exit circuit and a disk write spent on something the
    library already has.

    One lean `/api/jobs` read (the same bounded request RT-TAILSIFT and RT-FINDDEEP made
    cheap), grouped on the exact URL string. No new route, no schema, no server change,
    so it answers on the hub that is actually running rather than only after a restart.
    """
    code, rows = get(base, token, f"/api/jobs?limit={TAIL_SCAN_LIMIT}")
    if code == 0:
        out("dupes: hub not listening")
        return EXIT_NO_HUB
    if code in (404, 405):
        out("dupes: this hub has no /api/jobs - restart it onto the current build")
        return EXIT_NO_HUB
    if code != 200 or not isinstance(rows, list):
        out(f"dupes: refused ({code})")
        return EXIT_NO_TOKEN
    if not rows:
        out("dupes  nothing in the table yet - nothing has been asked for twice")
        return EXIT_OK
    groups: dict = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        url = str(row.get("url") or "").strip()
        if url:
            groups.setdefault(url, []).append(row)
    dupes = {url: group for url, group in groups.items() if len(group) > 1}
    extra = sum(len(group) - 1 for group in dupes.values())
    bound = (f"  [the newest {len(rows)} rows only - the table is longer]"
             if len(rows) >= TAIL_SCAN_LIMIT else "")
    out(f"dupes  {len(rows)} row(s) over {len(groups)} URL(s) - {len(dupes)} URL(s) "
        f"pulled more than once ({extra} extra row(s)){bound}")
    if not dupes:
        out("  no URL pulled twice - every row asked for something different")
        return EXIT_OK
    ordered = sorted(dupes.items(),
                     key=lambda kv: (-len(kv[1]), host_of(kv[0]) or kv[0]))
    cap = max(1, int(limit))
    for url, group in ordered[:cap]:
        statuses: dict = {}
        for row in group:
            word = str(row.get("status") or "?")
            statuses[word] = statuses.get(word, 0) + 1
        words = ", ".join(
            f"{word}x{count}" if count > 1 else word
            for word, count in sorted(statuses.items(), key=lambda kv: (-kv[1], kv[0])))
        names = {str(row.get("finalName") or "") for row in group if row.get("finalName")}
        pulled = _human_bytes(sum(int(row.get("bytesDone") or 0) for row in group))
        # The verdict the count alone does not give: N complete rows and one file name is
        # the same file rewritten N times; N names is N copies on disk.
        if len(names) <= 1 and statuses.get("complete", 0) > 1:
            verdict = "same file rewritten"
        elif len(names) > 1:
            verdict = f"{len(names)} names on disk"
        else:
            verdict = "no file landed"
        out(f"  {len(group):>3}x  {pulled:>9}  {words:<30} {verdict:<20} {url[:70]}")
    if len(ordered) > cap:
        out(f"  ... {len(ordered) - cap} more URL(s) pulled more than once "
            "(hub tail <status> for the rows)")
    return EXIT_OK


def verb_suspect(base: str, token: Optional[str], out, count: int = 15) -> int:
    """RT-TINYSUSPECT: `hub suspect [N]` — finished rows whose body is not media.

    `hub tail` can only annotate the page it printed, so the table-wide question
    ("how much of my library is actually junk?") had no answer anywhere: the
    measured census is 137 of 507 complete rows on 2026-12-16, and reading that
    off the tail would mean paging 507 lines and counting tildes by hand.

    One ask, no new endpoint and no schema: `/api/jobs?status=complete` already
    types the body (RT-TINYCOMPLETE). Two dialects are named rather than assumed:
    a hub older than the filter ignores `?status=` (caught from the rows, per
    RT-TAILSTATUS), and a hub older than the marker answers rows with no
    `landing` key at all — which is "I never typed this corpus", not "nothing is
    suspect", and gets the restart sentence instead of a clean bill.

    RT-SUSPECTHOME: the census is about the library, so the hub's own pulls are
    counted apart, by HOST and never by kind. Measured 2026-12-16 over the 552
    live `complete` rows: 28 were fetched from 127.0.0.1 (gauntlet fixtures named
    `gaunt-trav-…`, `gaunt-dup-…`, `CON_`, each 4,096 literal X's) and those 28
    WERE the entire `no-signature` class — the other 524 rows had none. Counting
    them in made the only unnameable bucket in the census belong entirely to the
    hub testing itself: 144 of 552 -> 116 of 524 library rows.
    """
    code, rows = get(base, token, "/api/jobs?status=complete")
    if code == 0:
        out("suspect: hub not listening")
        return EXIT_NO_HUB
    if code in (404, 405):
        out("suspect: this hub has no /api/jobs - restart it onto the current build")
        return EXIT_NO_HUB
    if code != 200 or not isinstance(rows, list):
        out(f"suspect: refused ({code})")
        return EXIT_NO_TOKEN
    if not rows:
        out("suspect: no complete rows in this hub")
        return EXIT_OK
    if not any("landing" in row for row in rows):
        out(f"suspect: this hub answers {len(rows)} rows but types none of them - "
            "restart it onto the build that reads the body")
        return EXIT_OK
    # The population is decided from the rows, never from the query string: an
    # old hub answers the filtered path with the unfiltered table.
    complete = [row for row in rows if str(row.get("status")) == "complete"]
    stale = len(complete) != len(rows)
    # RT-SUSPECTHOME: the question is about the library, so the hub's own pulls
    # are counted apart rather than mixed in — and named, never dropped quietly.
    library = [row for row in complete if not _is_self_test(row)]
    selftest = [row for row in complete if _is_self_test(row)]

    def _suspect_word(row: dict) -> str:
        word = str(row.get("landing") or "")
        return "" if word in ("", hub_disk.LANDING_MEDIA) else word

    bad = [row for row in library if _suspect_word(row)]
    for row in bad[:count]:
        item_id = str(row.get("itemId") or "?")
        name = row.get("finalName") or item_id
        size = _human_bytes(row.get("bytesDone") or 0)
        out(f"{item_id:<41} {str(row.get('landing')):<11} {size:>9}  "
            f"{str(name)[:52]}")
    tally: dict = {}
    for row in library:
        word = _suspect_word(row)
        if word:
            tally[word] = tally.get(word, 0) + 1
    parts = ", ".join(
        f"{n} {_LANDING_WORDS.get(word, word)}"
        for word, n in sorted(tally.items(), key=lambda kv: (-kv[1], kv[0])))
    if not complete:
        out("suspect: no complete rows in this hub")
    elif not library:
        out(f"suspect: no library rows to type - all {len(complete)} complete row(s) "
            "here were fetched from the hub itself")
    elif not bad:
        out(f"suspect: none of {len(library)} complete rows - every body is a media "
            "container of plausible size")
    else:
        out(f"suspect: {len(bad)} of {len(library)} complete rows are not what the "
            f"lane was asked for ({parts})")
    if selftest:
        hosts = sorted({_row_host(row) for row in selftest}) or ["the hub itself"]
        here = sum(1 for row in selftest if _suspect_word(row))
        out(f"self-test  {len(selftest)} complete row(s) fetched from "
            f"{', '.join(hosts)} - the hub's own pulls, not counted above"
            + (f" ({here} of them would have been suspect)" if here else ""))
    if bad and len(bad) > count:
        out(f"  newest {count} of {len(bad)}; hub suspect <N> asks for more")
    if stale:
        out("  note: this hub answered other statuses too, so it ignored ?status= "
            "- restart it onto the build that filters")
    return EXIT_OK


def post(base: str, token: Optional[str], path: str, payload: dict,
         timeout: float = 8.0) -> Tuple[int, dict]:
    """One POST with a JSON body. Same never-raises contract as get()."""
    request = urllib.request.Request(
        f"{base}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"content-type": "application/json",
                 **({"authorization": f"Bearer {token}"} if token else {})},
        method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw, status = response.read(), response.status
    except urllib.error.HTTPError as exc:
        raw, status = exc.read(), exc.code
    except (urllib.error.URLError, OSError):
        return 0, {}
    try:
        return status, json.loads(raw.decode("utf-8") or "{}")
    except (ValueError, UnicodeDecodeError):
        return status, {}


# The two browsers the dispense knows how to route to, and the words they answer
# to. Kept in the CLI because the hub accepts any string and silently treats an
# unknown browser as "no filter" -- a typo would dispense .onion rows to Chrome.
BROWSER_WORDS = {"tor": "tor", "onion": "onion", "chrome": "chrome", "clearnet": "clearnet"}


def verb_next(base: str, token: Optional[str], out, browser=None, limit: int = 3) -> int:
    """Ask the hub for the next bounded batch of stored URLs (RT-NEXT).

    /next has answered since RT-PRESENT with exactly zero callers: measured
    2026-12-14 on the live table, presentedAt is NULL in all 1226 rows, so the
    console's "At browser" card has never read anything but zero and the
    dispense's own promise -- that the next ask moves forward instead of handing
    out the same stale three -- had never been exercised. This verb is the
    hand-crank that makes it observable from a shell, and it proves the browser
    routing ("tor takes the .onion names") before any browser is wired to it.
    """
    body = {"limit": int(limit), "browser": browser}
    status, reply = post(base, token, "/next", body)
    if status == 0:
        out("next: hub not listening")
        return EXIT_NO_HUB
    if status in (401, 403):
        out(f"next: refused ({status}) - wrong token?")
        return EXIT_NO_TOKEN
    if status in (404, 405):
        out("next: this hub has no /next - restart it onto the current build")
        return EXIT_NO_HUB
    if status != 200 or not isinstance(reply, dict):
        out(f"next: refused ({reply.get('code') or status})")
        return EXIT_NO_HUB
    items = reply.get("items") or []
    waiting = reply.get("waiting")
    who = reply.get("browser") or "any"
    reclaimed = reply.get("reclaimed") or 0
    if not items:
        # Nothing waiting for this browser is a different sentence from a dead
        # hub or a filtered-out batch: the queue is empty for the ask. The lease
        # count still prints, because "nothing waiting" next to "2 leases
        # expired" means the expiry went to the other browser.
        out(f"next: nothing waiting for {who}"
            + (f"  |  {reclaimed} lease expired" if reclaimed else ""))
        return EXIT_OK
    out(f"next   {who} x{len(items)} marked {reply.get('marked', len(items))}"
        + (f"  |  {waiting} still waiting" if waiting is not None else "")
        + (f"  |  {reclaimed} lease expired" if reclaimed else ""))
    for item in items:
        bits = [str(item.get("itemId") or "?"), str(item.get("url") or "?")[:72]]
        if item.get("lane"):
            bits.append(str(item["lane"]))
        if item.get("proxy"):
            bits.append(f"via {item['proxy']}")
        out("  " + "  ".join(bits))
    return EXIT_OK


def _sh_quote(value) -> str:
    """One POSIX single-quoted word, safe to paste into a shell.

    `hub replay` exists to be pasted, so the quoting has to be the shell's rule
    rather than a cosmetic pair of apostrophes: a URL with a `'` in it (they
    happen on query strings from scraped pages) otherwise closes the quote early
    and the paste runs a different command than the one printed.
    """
    text = str(value if value is not None else "")
    return "'" + text.replace("'", "'\\''") + "'"


#: The request-stamp keys worth pasting back. Everything else the hub stores in
#: `request` (cookies, x-ranges, engine flags) changes what the server sees but
#: is not part of the one-line reproduction, and cookies are the one thing that
#: expires before the operator gets the shell open.
CURL_HEADER_KEYS = ("User-Agent", "Referer", "Range")


def _request_dict(row) -> dict:
    """The `request` stamp as a dict, whatever shape it travelled in.

    /item answers an object: db.get_item decodes the JSON column, so that is the
    normal case. The string branch is not paranoia -- the decode is inside a
    try in `_item_from_row`, so a stamp that was never valid JSON arrives here
    still a string -- and a caller with a hand-written row (a test, a future
    JSON client) should not have to know which. Anything unparseable becomes
    `{}`, which prints as "no request recorded", not as a crash or an invented
    header.
    """
    raw = row.get("request")
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _curl_line(row) -> str:
    """The reproduction command, built only from what the hub actually sent.

    Deliberately minimal: `-L` because every one of these URLs is a redirect
    chain (the CDN hops are the reason `route` exists), then the recorded
    headers, then the URL, then the output name. A UA is never invented -- a
    curl that silently adds `curl/8.x` to a lane-2 pull that used Chrome's UA
    will 403 and the operator will blame the network.
    """
    bits = ["curl -L"]
    request = _request_dict(row)
    lowered = {str(k).lower(): v for k, v in request.items()}
    for header in CURL_HEADER_KEYS:
        value = lowered.get(header.lower())
        if value:
            bits.append(f"-H {_sh_quote(f'{header}: {value}')}")
    bits.append(_sh_quote(row.get("url") or ""))
    bits.append("-o")
    bits.append(_sh_quote(row.get("finalName") or row.get("output") or "out.bin"))
    return " ".join(bits)


FIND_SCAN = 250   # rows the id resolver reads when a pasted id is not an exact match
FIND_DEEP_SCAN = TAIL_SCAN_LIMIT   # one widening re-read when the first scan came back full


def _match_ids(ids, value):
    """One fragment against a list of itemIds: (kind, payload), pure.

    Three tiers, first one with a candidate wins, so a prefix never degrades into
    a substring flood: exact, prefix (with or without the `item-` prefix),
    substring. More than one candidate is a refusal, not a guess — the hub has
    657 rows and hex ids collide. `not-found` carries how many ids were searched,
    because "not in this hub" is only true of what was read.
    """
    tiers = (
        [one for one in ids if one.lower() == value],
        [one for one in ids
         if one.lower().startswith(value)
         or one.lower().startswith("item-" + value)],
        [one for one in ids if value in one.lower()],
    )
    for candidates in tiers:
        if len(candidates) == 1:
            return "found", candidates[0]
        if len(candidates) > 1:
            return "ambiguous", candidates
    return "not-found", len(ids)


def find_items(base: str, token: Optional[str], values, scan: int = FIND_SCAN):
    """Resolve several pasted ids with ONE scan of the newest rows, or None.

    Returns `(answers, rows_by_id)` where answers maps each lowercased value to
    its (kind, payload) and rows_by_id maps an itemId to the lean row the scan
    carried. None means the scan could not be had (no hub, an old hub, a refusal)
    and the caller must proceed as if no resolution existed — never as if the ids
    were wrong. `hub retry` names N ids and mutates, so it cannot afford N scans,
    and a write to a guessed id is worse than a read from one.
    """
    wanted = [str(one).strip().lower() for one in values if str(one).strip()]
    if not wanted:
        return {}, {}
    code, rows = get(base, token, f"/api/jobs?limit={int(scan)}")
    if code != 200 or not isinstance(rows, list):
        return None
    ids = [str(row.get("itemId") or "") for row in rows if row.get("itemId")]
    answers = {value: _match_ids(ids, value) for value in wanted}
    return answers, {str(row.get("itemId")): row for row in rows
                     if row.get("itemId")}


def _find_one(base: str, token: Optional[str], value: str, scan: int):
    """One fragment against one scan of the newest rows; None if the scan failed."""
    answers = find_items(base, token, [value], scan=scan)
    if answers is None:
        return None
    return answers[0].get(value, ("not-found", 0))


def find_item(base: str, token: Optional[str], fragment, scan: int = FIND_SCAN,
              deep_scan: int = FIND_DEEP_SCAN):
    """Resolve a pasted id fragment to exactly one row — RT-FINDID.

    Both id-taking verbs were told to type what `hub tail` printed, and the tail
    prints a 41-wide column with trailing padding plus an `item-` prefix nobody
    remembers. Measured on the live hub 2026-12-16: `hub attempts h2tor001` and
    `hub attempts item-h2tor` both answered "no try recorded yet" while the row
    `item-h2tor001` had a recorded try — a wrong all-clear in the one card whose
    job is to say whether anything was tried. `hub replay` did say "is not in
    this hub", but about a row that IS in the hub.

    RT-FINDDEEP: the same sentence was still lying about older rows, because the
    resolver only read the newest 250. Measured live 2026-12-16 on hub
    c90c36647563: `hub attempts 8f9c3b5c` answered `8f9c3b5c is not in this hub
    (250 rows searched, newest first)` for a row that exists with **four recorded
    tries**, because the table held **895** rows — so 645 rows (72 %) were outside
    the claim. Fix: when the first scan came back FULL and found nothing, read
    again at `FIND_DEEP_SCAN` before declaring absence. Cost is one extra lean
    `/api/jobs`, paid only on a fragment miss — an exact id never comes here, a
    fresh fragment resolves in the first scan, and a small corpus whose first scan
    was not full has no unread rows to widen over.
    """
    value = str(fragment or "").strip().lower()
    if not value:
        return "not-found", 0
    answer = _find_one(base, token, value, scan)
    if answer is None:
        return "not-found", 0
    kind, payload = answer
    if kind == "not-found" and scan < deep_scan and int(payload or 0) >= scan:
        widened = _find_one(base, token, value, deep_scan)
        if widened is not None:
            kind, payload = widened
    return kind, payload


def _searched_words(rows_searched) -> str:
    """How far the resolver actually read, in the sentence that denies the row.

    `not-found` has always carried the count for a reason — "not in this hub" is
    only true of what was read — so once the bound bites, the sentence has to say
    it is a newest-N search rather than a whole-table one.
    """
    count = int(rows_searched or 0)
    if count >= FIND_DEEP_SCAN:
        return (f"the newest {count} rows searched, and the row may predate them "
                "- try `hub tail <status>`")
    return f"{count} rows searched, newest first - try `hub tail`"


def _find_report(verb: str, fragment, kind, payload) -> Optional[str]:
    """One line per resolution outcome, or None when the caller continues silently."""
    if kind == "ambiguous":
        more = f" +{len(payload) - 5} more" if len(payload) > 5 else ""
        return (f"{verb}: {fragment} matches {len(payload)} rows - "
                f"{', '.join(payload[:5])}{more}")
    if kind == "found" and payload != fragment:
        return f"{fragment} -> {payload} (resolved from a fragment)"
    return None


def _absent_hint(body: dict) -> str:
    """RT-REPLAYWHY: the only cause the replay card is allowed to name for a
    missing stamp — the row's own date.

    The card used to explain every absence with a schema change:
    `not stamped (row predates RT-ROUTE)`, `not timed (row predates RT-DURATION)`,
    `no request recorded (row predates RT-STAMP)`. That is a cause the CLI cannot
    observe: it does not know when the running hub grew each column, and the claim
    is measurably false. Measured 2026-12-16 on the live table: the first
    route-stamped row is 2026-12-14T05:52:58Z, yet **132 rows that moved bytes
    have no route stamp and were created after that instant** (the newest at
    21:42:19 the same day), and **135 rows postdate the first timed row with no
    durationMs**. For those, the card asserted a history that is not theirs.

    The row's date is always true, and it is the one datum an operator can
    compare against what the hub does now — so the card prints that and stops
    telling a story.
    """
    created = str(body.get("createdAt") or "").strip()
    if not created:
        return "(no date on the row)"
    return f"(row {created[:19].replace('T', ' ')})"


def verb_replay(base: str, token: Optional[str], out, item_id: str) -> int:
    """Print the one-screen truth about a single item, and how to run it again.

    `hub tail` tells you what happened to a row and `hub attempts` tells you how
    many times, but neither answers the question that actually arrives at 2am:
    *"what did the hub send, and can I make it happen again?"* That answer was
    already stored -- route, proxy, referer, pageUrl and the request stamp
    (RT-STAMP/RT-ROUTE) -- and it was unreadable, because /items/state returns
    the event shape and the event shape has none of it.

    Bounded on purpose: one card, four facts, one command. The whole corpus is
    `hub tail`; this is the item you are arguing with.
    """
    status, body = get(base, token, f"/item?itemId={urllib.parse.quote(item_id)}")
    if status == 0:
        out("replay: hub not listening")
        return EXIT_NO_HUB
    if status in (401, 403):
        out(f"replay: refused ({body.get('code') or status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status == 404 and (body.get("code") or "") == "item-unknown":
        # RT-FINDID: before declaring the row absent, try to resolve what was
        # pasted. "is not in this hub" about a row that is in the hub is worse
        # than the error it replaces, because it closes the inquiry.
        kind, payload = find_item(base, token, item_id)
        line = _find_report("replay", item_id, kind, payload)
        if kind == "ambiguous":
            out(line)
            return EXIT_BAD_ARGS
        if kind == "found" and payload != item_id:
            out(line)
            return verb_replay(base, token, out, payload)
        out(f"replay: {item_id} is not in this hub "
            f"({_searched_words(payload)})")
        return EXIT_BAD_ARGS
    if status in (404, 405):
        out("replay: this hub has no /item - restart it onto the current build")
        return EXIT_NO_HUB
    if status != 200 or not isinstance(body, dict):
        out(f"replay: hub answered {status} ({body.get('code') or '-'})")
        return EXIT_NO_HUB

    # RT-SCAR: only a status the error still explains earns the chip.
    error = _row_error(body)
    head = [f"replay {body.get('itemId') or item_id}", str(body.get("status") or "?")]
    if error:
        head.append(error)
    head.append(f"try {int(body.get('retryAttempt') or 0) + 1}")
    head.append(str(body.get("lane") or "no-lane"))
    out("  ".join(head))

    page = body.get("pageUrl") or body.get("referer")
    out(f"  page    " + (str(page)[:100] if page else "none recorded"))
    # RT-REPLAYWHY: every absence below is stated as a fact about the row, never
    # as a schema story the CLI cannot prove from here.
    hint = _absent_hint(body)
    route = body.get("route")
    out("  hop     " + (_hop_word(route) if route else f"not stamped {hint}"))
    # RT-DURATION: the run clock, not queue-plus-run. Spelled out when absent
    # because "no duration" and "zero duration" are different claims, and the
    # row cannot tell them apart from the CLI otherwise.
    ms = body.get("durationMs")
    out("  ran     " + (_human_ms(ms) if ms else f"not timed {hint}"))
    request = _request_dict(body)
    if request:
        stamp = ", ".join(f"{k}={str(v)[:60]}" for k, v in sorted(request.items()))
        out(f"  sent    {stamp[:160]}")
    else:
        out(f"  sent    no request recorded {hint}")
    done, total = body.get("bytesDone") or 0, body.get("bytesTotal")
    out("  bytes   " + _size_column(done, total))
    out(f"  curl    {_curl_line(body)}")
    return EXIT_OK


def verb_attempts(base: str, token: Optional[str], out, item_id: str) -> int:
    """`hub attempts <itemId>` — every recorded try for one item, oldest first.

    Two human surfaces name the same thing and had drifted: `hub replay` printed
    `try 1` for a first try (retryAttempt + 1) while this card printed `try 0`
    (the raw column), so one item answered two different try numbers depending on
    which verb was asked, and nothing tested the rendering. Human surfaces are
    1-based here; the API keeps the 0-based column, which is what it is.
    """
    status, body = get(base, token, f"/attempts?itemId={urllib.parse.quote(item_id)}")
    if status == 0:
        out("attempts: hub not listening")
        return EXIT_NO_HUB
    if status in (401, 403):
        out(f"attempts: refused ({body.get('code') or status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status != 200:
        # A hub older than the attempts table answers 404/405 for this route.
        out(f"attempts: hub answered {status} - it predates /attempts, restart it "
            f"onto the current build")
        return EXIT_OK
    rows = body.get("attempts") or []
    if not rows:
        # RT-FINDID: an empty answer used to be the end of the inquiry, and it is
        # the one shape three different facts share — the row has genuinely never
        # been tried, the id was pasted without its `item-` prefix, or the row is
        # not in the hub at all. Resolve before concluding, because "no try
        # recorded yet" about a row the operator watched fail three times is a
        # false all-clear. Only the resolution path returns early, so a real row
        # still gets its lineage line below.
        kind, payload = find_item(base, token, item_id)
        line = _find_report("attempts", item_id, kind, payload)
        if kind == "found" and payload != item_id:
            out(line)
            return verb_attempts(base, token, out, payload)
        if kind == "ambiguous":
            out(line)
            return EXIT_BAD_ARGS
        if kind == "not-found":
            out(f"attempts: {item_id} is not in this hub "
                f"({_searched_words(payload)})")
            return EXIT_BAD_ARGS
    # RT-LINEAGE: the chain goes first, because a console retry is a NEW row —
    # without this line the card reads "no try recorded yet" over a file the
    # operator has already watched fail three times. A hub older than the column
    # sends no lineage key, and silence is the right answer there.
    chain = body.get("lineage") or []
    if len(chain) > 1 or (chain and chain[0].get("missing")):
        out("lineage: " + " -> ".join(
            f"{entry.get('itemId')}{' [gone]' if entry.get('missing') else ''}"
            for entry in chain))
    if not rows:
        out(f"{item_id}: no try recorded yet (the hub records a try only from the "
            f"build that added /attempts)")
        return EXIT_OK
    saw_clock = False
    for row in rows:
        clock = _human_clock(row.get("finishedAt"))
        saw_clock = saw_clock or bool(clock)
        bits = [f"try {int(row.get('attempt') or 0) + 1}",
                f"{clock:>8}",
                f"{row.get('lane') or 'no-lane':<16}",
                f"{str(row.get('outcome') or '?'):<10}",
                f"{_human_ms(row.get('ms')):>9}"]
        if row.get("bytesDone"):
            bits.append(f"{_human_bytes(row['bytesDone']):>10}")
        if row.get("errorClass") or row.get("errorCode"):
            bits.append(f"{row.get('errorClass') or '-'}/{row.get('errorCode') or '-'}")
        if row.get("proxy"):
            bits.append(f"via {row['proxy']}")
        out("  ".join(str(bit) for bit in bits))
    # Named once rather than per row: the epoch is stored raw, so the reader has
    # to know which clock these times are on before comparing them to a row's
    # ISO startedAt, which is UTC too.
    out(f"({len(rows)} recorded attempt(s) for {item_id}"
        f"{', times UTC' if saw_clock else ''})")
    return EXIT_OK


def verb_bootlog(base: str, token: str, out=print, count: Optional[int] = None) -> int:
    """`hub bootlog [N]` — the boot lines pythonw threw away.

    The 404 arm is the reason get() never raises: an up hub that predates the
    route needs a restart, a down hub needs starting, and those are different
    operator actions. Exit codes match verb_status — 0 only for an answer.
    """
    query = f"/api/bootlog?lines={count}" if count else "/api/bootlog"
    status, body = get(base, token, query)
    if status == 0:
        out("hub bootlog: no hub answering "
            "(start it, or check the port in config.json)")
        return EXIT_NO_HUB
    if status == 403:
        out("hub bootlog: the hub refused this token (bad-token)")
        return EXIT_NO_TOKEN
    if status in (404, 405):
        # 405 too, measured: this hub answers an unknown GET with 405 Method Not
        # Allowed (a catch-all route takes the path first), so a 404-only guard
        # would let an old hub fall through to "nothing captured" — an answer about
        # a capture it never had. Same false-all-clear class as `verb_names`.
        out("hub bootlog: this hub predates the boot log — restart it to capture one")
        return EXIT_NO_HUB
    if not body.get("captured"):
        out("hub bootlog: nothing captured — this process started before the "
            "capture existed; restart the hub")
        return EXIT_OK
    rows = body.get("lines") or []
    if not rows:
        out("hub bootlog: the capture is armed but no boot line was recorded")
        return EXIT_OK
    for row in rows:
        out(f"  {row}")
    dropped = int(body.get("dropped") or 0)
    tail = f" +{dropped} dropped" if dropped else ""
    state = "frozen" if body.get("frozen") else "boot still running"
    out(f"({len(rows)} shown of {int(body.get('count') or len(rows))} captured, "
        f"limit {body.get('limit')}{tail}, {state})")
    return EXIT_OK


def verb_names(base: str, token: str, out=print, limit: int = 3,
               action: Optional[str] = None) -> int:
    """`hub names [N] | preview | fix` — what the library root holds that the operator cannot use.

    RT-NAMEAUDIT / RT-NAMEFIX. Every other verb asks the database; this one asks
    the disk, because the operator's complaint has always been about the folder.
    The three classes carry different sentences on purpose: an extensionless file
    is a naming bug with real bytes behind it, a zero-byte file is a scrape that
    handed over the wrong link, and an unclaimed file is simply not a hub
    download — saying "orphan" there would call the extension's own saves trash.

    `preview` runs the repair's own decision path without renaming (same code, so
    the preview cannot promise a move the repair then refuses); `fix` performs it.
    Both are explicit — nothing renames the operator's library behind their back.
    """
    if action in ("fix", "preview"):
        # RT-NAMESASK: two asks ride one route and must not print one sentence.
        # Measured on the live hub, `hub names preview` and `hub names fix`
        # answered BYTE-IDENTICALLY (`hub names fix: this hub has no
        # /api/names/fix - restart it onto the current build`, rc 4 both), so the
        # preview reported itself as the repair it did not run — and on a non-200
        # "nothing renamed" promised a fact the operator had not asked the hub to
        # undertake. The route really is `/api/names/fix` for both (a preview is
        # `?dryRun=1` on the same route, and the server echoes `dryRun` back), so
        # the fix is to name the ASK while naming the route honestly.
        ask = "preview" if action == "preview" else "fix"
        query = "/api/names/fix?dryRun=1" if action == "preview" else "/api/names/fix"
        status, reply = post(base, token, query, {})
        if status in (404, 405):
            out(f"hub names {ask}: this hub has no /api/names/fix"
                + (" (a preview rides that route as a dry run)"
                   if ask == "preview" else "")
                + " - restart it onto the current build")
            return EXIT_NO_HUB
        if status != 200 or not isinstance(reply, dict):
            out(f"hub names {ask}: the hub answered {status} - "
                + ("no preview to read" if ask == "preview" else "nothing renamed"))
            return EXIT_NO_HUB
        verb = "would rename" if reply.get("dryRun") else "renamed"
        moved = int((reply.get("wouldRepair") if reply.get("dryRun")
                     else reply.get("repaired")) or 0)
        mb = int(reply.get("bytes") or 0) / (1024 * 1024)
        out(f"names  {verb} {moved} file(s), {mb:.1f} MB "
            f"of {reply.get('candidates', 0)} candidate(s)"
            + (f"; refused {reply.get('refused', 0)}" if reply.get("refused") else "")
            + (f"; already named {reply.get('unchanged', 0)}"
               if reply.get("unchanged") else ""))
        for move in (reply.get("moves") or [])[:max(1, int(limit))]:
            out(f"    {move['from'][:52]!s} -> {move['to'][:58]!s}")
        for refusal in (reply.get("refusals") or [])[:max(1, int(limit))]:
            out(f"    kept  {refusal['name'][:52]!s}  ({refusal['reason']})")
        if reply.get("journal"):
            out(f"  journal {reply['journal']}")
        elif reply.get("dryRun"):
            out("  nothing renamed - this was a preview")
        return EXIT_OK
    status, body = get(base, token, f"/api/names?limit={max(1, int(limit))}")
    if status == 0:
        out("hub names: no hub answering (start it, or check the port in config.json)")
        return EXIT_NO_HUB
    if status == 403:
        out("hub names: the hub refused this token (bad-token)")
        return EXIT_NO_TOKEN
    # 405 as well as 404, measured rather than assumed: this hub answers an
    # unknown GET with 405 Method Not Allowed — a catch-all POST route catches the
    # path first — so a 404-only guard let an old hub print "clean" for an audit it
    # never ran, which is a false all-clear on the operator's own library.
    if status in (404, 405):
        out("hub names: this hub has no /api/names - restart it onto the current build")
        return EXIT_NO_HUB
    if status != 200:
        out(f"hub names: the hub answered {status} - no audit to read")
        return EXIT_NO_HUB
    if not isinstance(body, dict):
        out(f"hub names: unexpected answer (status {status})")
        return EXIT_NO_HUB
    dead = body.get("noExtension") or {}
    empty = body.get("zeroByte") or {}
    unclaimed = body.get("orphans") or {}
    out(f"names  {body.get('root', '?')} - {body.get('scanned', 0)} file(s) "
        f"scanned, {body.get('claimed', 0)} name(s) claimed by a row")
    if dead.get("count"):
        mb = int(dead.get("bytes") or 0) / (1024 * 1024)
        out(f"  no extension  {dead['count']} file(s), {mb:.1f} MB - real media, "
            f"unopenable by name"
            + (f"; {dead['unsniffable']} of unknown type"
               if dead.get("unsniffable") else ""))
        for row in (dead.get("examples") or [])[:max(1, int(limit))]:
            out(f"    {row['name'][:56]!s} -> "
                f"{row['wouldBecome'] or '(sniff found nothing)'}")
    if empty.get("count"):
        out(f"  zero byte       {empty['count']} file(s)")
        for row in (empty.get("examples") or [])[:max(1, int(limit))]:
            out(f"    {row['name'][:56]!s}"
                + ("" if row.get("claimed") else "  (claimed by no row)"))
    if unclaimed.get("count"):
        mb = int(unclaimed.get("bytes") or 0) / (1024 * 1024)
        out(f"  not a hub file  {unclaimed['count']} file(s), {mb:.1f} MB "
            f"(.json sidecars excluded)")
        for row in (unclaimed.get("examples") or [])[:max(1, int(limit))]:
            out(f"    {row['name'][:56]!s}  {int(row['bytes']) / (1024 * 1024):.1f} MB")
    if not (dead.get("count") or empty.get("count") or unclaimed.get("count")):
        out("  clean - every file has an extension, none is empty, all are claimed")
    return EXIT_OK


def run(argv: List[str], base: Optional[str] = None, token: Optional[str] = None,
        out=print) -> int:
    """Entry point for `hub status|lanes|tail|attempts|next|replay|bootlog|pages|names`.
    Returns an exit code."""
    verb = argv[0] if argv else "status"
    if verb not in VERBS:
        out(f"hub: unknown verb {verb!r} (expected one of {', '.join(VERBS)})")
        return EXIT_BAD_ARGS
    # RT-HELPVERBS: per-verb help, answered before the base URL and the token are
    # resolved, because "what can I type here" is a question a shell can ask with
    # no hub running. retry and pull are excluded: they already honoured these
    # words (measured) with a longer, verb-specific usage string, and this must
    # not overwrite a better message with a shorter one.
    if verb not in ("retry", "pull") and len(argv) > 1 \
            and str(argv[1]).strip().lower() in HELP_WORDS:
        out(_verb_line(verb))
        out("       (hub help lists every verb)")
        return EXIT_OK
    base = base or resolve_base()
    if token is None:
        token = client_token()
        if not token:
            out("hub: no token to ask with (ABLIERATED_HUB_TOKEN is unset and the "
                f"credential store is empty - {HUB_TOKEN_SERVICE}/{HUB_TOKEN_ACCOUNT})")
            return EXIT_NO_TOKEN
    if verb == "status":
        return verb_status(base, token, out)
    if verb == "lanes":
        first = str(argv[1]).strip().lower() if len(argv) > 1 else ""
        if first in ("census", "all"):
            # A number after the word is the line cap; anything else is ignored
            # rather than guessed at, as in `pages` and `names`.
            cap = 10
            for arg in argv[2:]:
                if str(arg).strip().isdigit():
                    cap = max(1, int(arg))
            return verb_lanes_census(base, token, out, limit=cap)
        if first == "reset":
            rest = [str(one).strip() for one in argv[2:] if str(one).strip()]
            if not rest:
                out("usage: hub lanes reset <host> [lane]   (clears one lane's "
                    "demotion; the lane defaults to Lane2Direct)")
                return EXIT_BAD_ARGS
            return verb_lanes_reset(base, token, out, rest[0],
                                    rest[1] if len(rest) > 1 else None)
        hosts = argv[1:] or None
        return verb_lanes(base, token, out, hosts=hosts)
    if verb == "pages":
        # Only a number is read as the limit; anything else is ignored rather
        # than guessed at, because a silent fallback is how a flag lies.
        # RT-PAGESBAD adds one word: `worst` (or `dead`) orders the tabs by how
        # many payloads they lost instead of how many they produced.
        limit, order = 20, "payloads"
        for arg in argv[1:]:
            word = str(arg).strip()
            if word.isdigit():
                limit = max(1, int(word))
            elif word.lower() in ("worst", "dead"):
                order = "dead"
        return verb_pages(base, token, out, limit=limit, order=order)
    if verb == "dupes":
        # Same rule as `pages`: only a number is the limit, anything else is
        # ignored rather than guessed at.
        limit = 10
        for arg in argv[1:]:
            if str(arg).strip().isdigit():
                limit = max(1, int(arg))
        return verb_dupes(base, token, out, limit=limit)
    if verb == "next":
        browser, limit = None, 3
        for arg in argv[1:]:
            word = str(arg).strip().lower()
            if word in BROWSER_WORDS:
                browser = BROWSER_WORDS[word]
                continue
            if word.isdigit():
                value = int(word)
                if value < 1:
                    out("hub next: a batch of 0 asks for nothing")
                    return EXIT_BAD_ARGS
                if value > 8:
                    # The ceiling is the hub's own (NextPayload le=8) and it is the
                    # 178-windows rule in force: say so rather than clamp quietly.
                    out("hub next: the hub caps one ask at 8 URLs - that is the "
                        "178-links-must-not-become-178-windows rule; ask again")
                    return EXIT_BAD_ARGS
                limit = value
                continue
            out(f"hub next: {arg!r} is not a browser (tor, onion, chrome, clearnet) "
                "or a batch size (1-8)")
            return EXIT_BAD_ARGS
        return verb_next(base, token, out, browser=browser, limit=limit)
    if verb == "bootlog":
        count = None
        if len(argv) > 1:
            if not str(argv[1]).isdigit():
                out(f"hub bootlog: {argv[1]!r} is not a line count (N most recent)")
                return EXIT_BAD_ARGS
            count = max(1, int(argv[1]))
        return verb_bootlog(base, token, out, count=count)
    if verb == "names":
        # A number is the example count; `fix`/`preview` are the two repair asks.
        # Anything else is ignored rather than guessed at, as in `pages`.
        limit, action = 3, None
        for arg in argv[1:]:
            word = str(arg).strip().lower()
            if word.isdigit():
                limit = max(1, int(word))
            elif word in ("fix", "preview", "dry"):
                action = "preview" if word in ("preview", "dry") else "fix"
        return verb_names(base, token, out, limit=limit, action=action)
    if verb == "attempts":
        if len(argv) < 2:
            out("usage: hub attempts <itemId>   (ids are the first column of "
                "`hub tail`; a fragment works - `1f0a9b77` finds item-1f0a9b77)")
            return EXIT_BAD_ARGS
        return verb_attempts(base, token, out, argv[1])
    if verb == "replay":
        if len(argv) < 2:
            out("usage: hub replay <itemId>   (ids are the first column of "
                "`hub tail`; a fragment works; one card: hop, referer, request "
                "stamp, and the curl that repeats it)")
            return EXIT_BAD_ARGS
        return verb_replay(base, token, out, argv[1])
    if verb == "probe":
        if len(argv) < 2:
            out("usage: hub probe <url> [sec]   (one request, from the hub's exit - "
                "not the shell's, so a probe cannot leak the home line)")
            return EXIT_BAD_ARGS
        seconds = None
        if len(argv) > 2:
            if not str(argv[2]).isdigit():
                out(f"hub probe: {argv[2]!r} is not a timeout in seconds (1-120)")
                return EXIT_BAD_ARGS
            seconds = max(1, min(120, int(argv[2])))
        return verb_probe(base, token, out, argv[1], timeout=seconds)

    if verb == "throughput":
        return verb_throughput(base, token, out, argv[1:])
    if verb == "routes":
        return verb_routes(base, token, out)
    if verb == "prune":
        statuses = argv[1:] or ["expired"]
        return verb_prune(base, token, out, statuses)
    if verb == "retry":
        # `--failed` / `--expired` name a sweep; anything else is an itemId. A
        # bare `hub retry` is a usage error rather than a silent no-op, because a
        # command that prints nothing looks like a command that did nothing.
        usage = ("usage: hub retry <itemId|fragment> [...] [--failed] [--expired] [preview]   "
                 "(re-arms a dead row back to queued; a sweep asks the hub which "
                 "rows are dead, only failed/expired are re-armable, and `preview` "
                 "prints the rows without writing them)")
        flags = {"--failed": "failed", "--expired": "expired"}
        ids, statuses = [], []
        preview = False
        for arg in argv[1:]:
            text = str(arg).strip()
            if not text:
                continue
            if text.lower() in ("-h", "--help", "help"):
                out(usage)
                return EXIT_OK
            # Checked before the flag branch, because `--dry` has two dashes and is
            # still this word; checked before the id branch, because an unpicked-up
            # word here silently becomes an itemId the hub reports as `missing`.
            if text.lower() in ("preview", "dry", "--preview", "--dry"):
                preview = True
                continue
            if text.startswith("--"):
                mapped = flags.get(text.lower())
                if not mapped:
                    out(f"hub retry: unknown flag {text} "
                        "(try --failed or --expired; anything else is an itemId)")
                    return EXIT_BAD_ARGS
                statuses.append(mapped)
            else:
                ids.append(text)
        if not ids and not statuses:
            out(usage)
            return EXIT_BAD_ARGS
        return verb_retry(base, token, out, ids, statuses, preview=preview)
    if verb == "pull":
        # RT-PULLVIA: the flags are `--tor` and `--via host:port`, and they are read
        # anywhere in the line, because `hub pull <url> --tor` is the shape that gets
        # typed when the thought arrives after the URL. Only `--`-prefixed words are
        # flags: a bare `tor` is a legitimate file stem, and stealing it would make
        # `hub pull <url> tor` name a file "tor" half the time by accident.
        pull_usage = ("usage: hub pull [--tor | --via host:port] <url> [name]"
                      "   (queues one URL and lets the worker pool run it; [name] is"
                      " the file stem — without it the hub names the row from the URL"
                      " and appends the itemId)")
        positional: List[str] = []
        via: Optional[str] = None
        index = 1
        while index < len(argv):
            text = str(argv[index]).strip()
            index += 1
            if not text:
                continue
            lowered = text.lower()
            if lowered in ("-h", "--help", "help"):
                out(pull_usage)
                return EXIT_OK
            if lowered == "--tor":
                via = "tor"
                continue
            if lowered == "--via":
                if index >= len(argv):
                    out("hub pull: --via needs a value - hub pull --via "
                        "127.0.0.1:9055 <url> [name]")
                    return EXIT_BAD_ARGS
                value = str(argv[index]).strip()
                index += 1
                if not value or value.startswith("--"):
                    out("hub pull: --via needs a value - hub pull --via "
                        "127.0.0.1:9055 <url> [name]")
                    return EXIT_BAD_ARGS
                via = value
                continue
            if text.startswith("--"):
                out(f"hub pull: unknown flag {text} (try --tor or --via host:port)")
                return EXIT_BAD_ARGS
            positional.append(text)
        if not positional:
            out(pull_usage)
            return EXIT_BAD_ARGS
        return verb_pull(base, token, out, positional[0],
                         " ".join(positional[1:]) if len(positional) > 1 else None,
                         via=via)
    if verb == "suspect":
        # RT-TINYSUSPECT: only a number is honoured, and a second number wins —
        # the rule `pages` and `names` already follow. A word that is not a
        # number is refused rather than ignored, because a silent fallback is how
        # a flag lies.
        suspect_count = 15
        for arg in argv[1:]:
            word = str(arg).strip()
            if not word:
                continue
            if not word.isdigit():
                out(f"hub suspect: {word!r} is not a number")
                return EXIT_BAD_ARGS
            suspect_count = max(1, int(word))
        return verb_suspect(base, token, out, count=suspect_count)
    # RT-TAILSTATUS: the tail's own argument parse. `N` and a status word in either
    # order, validated against ItemState rather than passed through — a typo'd status
    # that reaches the hub is a 200 with the whole table in it, which is the loudest
    # possible way to be wrong. Only one of each is honoured; a second number wins.
    count, status = 15, None
    for arg in argv[1:]:
        word = str(arg).strip()
        if not word:
            continue
        if word.isdigit():
            count = max(1, int(word))
            continue
        candidate = word.lower()
        if candidate in TAIL_STATUSES:
            status = candidate
            continue
        out(f"hub tail: {word!r} is not a number or a status "
            f"({', '.join(TAIL_STATUSES)})")
        return EXIT_BAD_ARGS
    return verb_tail(base, token, out, count=count, status=status)


def verb_routes(base: str, token: Optional[str], out) -> int:
    """Full route/egress tally — RT-ROUTE-AUDIT.

    `hub status` prints a one-line hops summary; this is the whole table:
    every route stamp, the unstamped count, and the egress posture the hub
    reported at /health. The question it answers is "did every byte leave
    through the exit, or did some ride the home line?" — the audit the
    hidden-pull hardening exists to keep at zero.
    """
    health_status, health = get(base, token, "/health")
    if health_status == 0:
        out("hub: not listening")
        return EXIT_NO_HUB
    if health_status in (401, 403):
        out(f"hub: refused ({health.get('code') or health_status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    out(f"hub {health.get('status', '?')}  v{health.get('version', '?')}  "
        f"port {health.get('port', '?')}  up {_human_uptime(health.get('uptime'))}")
    posture = egress_line(health)
    out(posture if posture else "egress  hub did not report - restart it onto the current build")
    summary_status, summary = get(base, token, "/api/summary")
    if summary_status != 200 or not isinstance(summary, dict):
        out("table shape: this hub has no /api/summary - restart it onto the current build")
        return EXIT_OK
    routes = summary.get("routes") or {}
    if not isinstance(routes, dict) or not routes:
        out("routes  none stamped")
    else:
        hops = [(name, count) for name, count in routes.items()
                if name != "(unstamped)" and count]
        hops.sort(key=lambda pair: -pair[1])
        out("routes  " + (", ".join(f"{_hop_word(name)} {count}"
                                    for name, count in hops) or "none stamped"))
        unstamped = routes.get("(unstamped)")
        audit = summary.get("routeAudit") or {}
        # RT-AUDITWORD: the clause begins ", of which N pulled bytes", so its
        # host sentence is the UNSTAMPED count it counts into — `hub status`
        # already attaches it there and reads correctly. Here it was bolted onto
        # the audit line instead, and the live hub printed
        # `42 stamped and moving, of which 425 pulled bytes (18.0 GB)` — a
        # sentence where the second number is larger than the first and neither
        # is what it modifies.
        audit_clause = _route_audit_clause(audit)
        if unstamped:
            out(f"        {unstamped} unstamped (predates the route stamp; not "
                f"evidence of the home line)" + audit_clause)
        if audit:
            # Printed whenever the hub answered with the field, including a
            # table with nothing stamped in it: `audit 0 stamped / 0 stamped
            # and moving` is itself a coverage number, and test_route_audit
            # pins that the line is here when the field is and absent when it
            # is not.
            # With no silence rows the clause can only be the "every row that
            # pulled bytes has a hop" variant, and that one belongs on this line.
            out(f"        audit   {int(audit.get('stamped') or 0)} stamped"
                f" / {int(audit.get('movedStamped') or 0)} stamped and moving"
                f"  |  {_human_bytes(int(audit.get('bytesStamped') or 0))}"
                f" of bytes attributed"
                + ("" if unstamped else audit_clause))
        unproxied = _unproxied_line(summary.get("routeAudit"))
        if unproxied:
            out("        " + unproxied)
    # RT-OFFEREDREAD: what was OFFERED, beside what served. A row that read
    # `bypassed` could not say which exit it bypassed, and `home` could not say
    # whether an exit was ever on the table; this line answers both, in the same
    # port-is-the-difference words. An older hub has no `offered` key at all, so
    # the line is absent rather than zero — a number the hub never computed is
    # not a number that came back empty.
    offers = summary.get("offered")
    if isinstance(offers, dict) and offers:
        named = [(name, count) for name, count in offers.items()
                 if name != "(unoffered)" and count]
        named.sort(key=lambda pair: -pair[1])
        line = "offers  " + (", ".join(f"{_hop_word(name)} {count}"
                                       for name, count in named) or "none named")
        unoffered = offers.get("(unoffered)")
        if unoffered:
            line += (f"  |  {unoffered} unoffered (predates the offer stamp; "
                     f"not evidence of the home line)")
        out(line)
    out(f"total   {summary.get('total', '?')} items")
    return EXIT_OK


def verb_probe(base: str, token: Optional[str], out, url: str,
               timeout: Optional[int] = None) -> int:
    """Ask the hub to touch one URL and report what came back - RT-PROBE.

    `hub probe <url> [sec]`. The hub does the fetching, not the shell: curl and
    stock Python are 403 Cf-Mitigated on this stack, and a CLI process that is not
    proxy-aware would put the residential IP on the very wire it is asking about.
    An origin's 404 and 410 are ANSWERS, so the verb exits 0 for them; the exit
    codes stay reserved for the shell's own problems - no hub, wrong token, wrong
    arguments.
    """
    query = "/api/probe?url=" + urllib.parse.quote(url, safe="")
    if timeout:
        query += f"&timeoutSec={timeout}"
    status, body = get(base, token, query)
    if status == 0:
        out("hub probe: no hub answering (start it, or check the port in config.json)")
        return EXIT_NO_HUB
    if status in (401, 403):
        refused = body.get("code") if isinstance(body, dict) else status
        out(f"hub probe: refused ({refused}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status in (404, 405):
        out("hub probe: this hub has no /api/probe - restart it onto the current build")
        return EXIT_NO_HUB
    if status == 400 and isinstance(body, dict):
        out(f"hub probe: {body.get('code') or 'the hub refused this URL'}")
        return EXIT_BAD_ARGS
    if status != 200 or not isinstance(body, dict):
        out(f"hub probe: the hub answered {status} - no reading to give")
        return EXIT_NO_HUB
    hop = _hop_word(body.get("hop")) if body.get("hop") else "?"
    ms = body.get("ms")
    if body.get("error"):
        out(f"probe    no answer from the wire: {body.get('code')}  via {hop}"
            + (f"  {ms} ms" if ms is not None else ""))
        return EXIT_OK
    declared = body.get("bytesTotal")
    parts = [str(body.get("status") or "?"),
             str(body.get("contentType") or "no content type"),
             _human_bytes(declared) if declared else "size not declared",
             f"via {hop}"]
    if ms is not None:
        parts.append(f"{ms} ms")
    out("probe    " + "  ".join(parts))
    final = body.get("finalUrl")
    if final and final != url:
        out("         redirected to " + str(final))
    return EXIT_OK


def verb_throughput(base: str, token: Optional[str], out, args) -> int:
    """Per-host delivery rate from the rows the worker timed -- RT-THRUHIST.

    `hub throughput [host]`. /health's rate is a five-second window that lives in
    one process and dies with it; this answers the question that survives a
    restart -- what does this host actually give me. The denominator is printed
    first on purpose: most of the table predates V19's clock, and a median
    computed on a subset has to say so on the same screen as the number.
    """
    host = str(args[0]).strip() if args and str(args[0]).strip() else None
    query = "/api/throughput?window=1500&limit=8"
    if host:
        query += "&host=" + urllib.parse.quote(host)
    status, body = get(base, token, query)
    if status == 0:
        out("hub throughput: no hub answering (start it, or check the port in config.json)")
        return EXIT_NO_HUB
    if status in (401, 403):
        refused = body.get("code") if isinstance(body, dict) else status
        out(f"hub throughput: refused ({refused}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status in (404, 405):
        out("hub throughput: this hub has no /api/throughput - restart it onto the current build")
        return EXIT_NO_HUB
    if status != 200 or not isinstance(body, dict):
        out(f"hub throughput: the hub answered {status} - no rate to read")
        return EXIT_NO_HUB
    rows = int(body.get("windowRows") or 0)
    timed = int(body.get("timedRows") or 0)
    out(f"throughput  {timed} of {rows} row(s) in the window carry a duration"
        + ("" if timed else "  (the clock starts with V19)"))
    try_rows = int(body.get("tryRows") or 0)
    timed_tries = int(body.get("timedTryRows") or 0)
    if try_rows:
        out(f"tried       {timed_tries} of {try_rows} attempt(s) moved bytes"
            "  (dead tries too; each rate below is the median of its own sample)")
    else:
        out("tried       no attempt rows yet - every per-try rate below is blank")
    hosts = body.get("hosts") or []
    if not isinstance(hosts, list) or not hosts:
        out("  nothing timed yet - no row in the window has a duration to divide by")
        return EXIT_OK
    for entry in hosts:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("host") or "?")
        mbps = entry.get("mbps")
        rate = ""
        if mbps is not None:
            rate = (f"  {float(mbps):.1f} Mbps median"
                    f" ({float(entry.get('mbpsLow') or 0):.1f} low,"
                    f" {float(entry.get('mbpsHigh') or 0):.1f} high)")
        # RT-THRUALL: the per-try rate carries only its LOW, not the full spread
        # — the landed row already prints a spread on the same line, and the
        # floor of a dying host is the number that makes you look at the exit.
        try_rate = ""
        if entry.get("tryMbps") is not None:
            try_rate = (f"  | {float(entry['tryMbps']):.1f} Mbps per try"
                        f" ({float(entry.get('tryMbpsLow') or 0):.1f} low,"
                        f" {int(entry.get('tries') or 0)} try(s))")
        out(f"  {name[:46]:46s} {int(entry.get('pulls') or 0):>4} pull(s)"
            f" / {int(entry.get('timed') or 0):>4} timed"
            f"  {_human_bytes(int(entry.get('bytes') or 0)):>9}{rate}{try_rate}")
    if body.get("filtered"):
        out(f"  filtered to {host!r}; the counts above are that host only")
    return EXIT_OK


def verb_prune(base: str, token: Optional[str], out, statuses) -> int:
    """Clear terminal rows by STATUS — RT-PRUNE-EXPIRED.

    `hub prune` (default: expired) or `hub prune expired failed cancelled`.
    The age-gated retention never fires under `retention_days: 0`, so the
    expired backlog (dead links that will never re-succeed) accumulates
    forever. This is the on-demand counterpart. `complete` is never pruned
    (it is the library); `failed` and `cancelled` only when named.
    """
    allowed = {"expired", "failed", "cancelled"}
    bad = [s for s in statuses if s not in allowed]
    if bad:
        out(f"hub prune: {','.join(bad)} not prunable (allowed: expired, failed, cancelled)")
        return EXIT_BAD_ARGS
    status, body = post(base, token, "/api/prune", {"statuses": statuses})
    if status == 0:
        out("hub: not listening")
        return EXIT_NO_HUB
    if status in (401, 403):
        out(f"hub: refused ({body.get('code') or status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status != 200:
        out(f"hub prune: HTTP {status} {body.get('error') or ''} {body.get('detail') or ''}".strip())
        return EXIT_NO_HUB
    out(f"pruned {body.get('itemsPruned', 0)} item row(s) "
        f"({', '.join(body.get('statuses', statuses))}), "
        f"{body.get('jobsPruned', 0)} job(s), ledger kept {body.get('ledgerKept', '?')}")
    return EXIT_OK


# `hub retry --failed` asks /api/jobs who the dead rows are, and the hub's own
# /api/retry bounces a batch over 1000 (RT-BULK). Ask for at most the cap, so one
# command cannot build a request the hub will refuse on size.
RETRY_CAP = 1000
RETRYABLE = ("failed", "expired")


def _class_census(rows: List[dict], limit: int = 4) -> str:
    """RT-RETRYSIFT: which error classes the sweep is about to re-arm.

    The preview shows ten rows and `... N more`, so on the live table the operator
    read `would re-arm 863 row(s)` with no way to know that 154 of them are
    `expired-url` — a dead link, not a lost circuit. Counted by class, never
    class+code: the codes carry whole signed URLs (one measured code runs past 150
    characters) and a census that wraps is not a census.
    """
    counts: dict = {}
    for row in rows:
        name = str(row.get("errorClass") or "").strip()
        if name:
            counts[name] = counts.get(name, 0) + 1
    if not counts:
        return ""
    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    bits = ", ".join(f"{name} x{count}" for name, count in ordered[:limit])
    rest = len(ordered) - limit
    return f"classes: {bits}" + (f" (+{rest} more class(es))" if rest > 0 else "")


def _rearm_history(rows: List[dict]) -> str:
    """What this hub's own rows say about re-arming — measured, not asserted.

    Measured live 2026-12-16 over 863 rows: 159 carry `retryAttempt >= 1` and only
    **36** of them completed; **121 are terminal again** (66 expired-url/http-410,
    25 signing-expired, 20 hub-offline/yt-dlp-exit-1, 4 not-found, 2
    engine-missing). That is luffy's rule — "after a timeout, check jobs before
    retrying" — as a number, and it is why the sweep has to say what it is
    sweeping: a re-arm is a re-fetch of a URL that may already be gone, not a
    repair.

    Empty string for no population, and `again` counts only failed/expired on
    purpose: a re-armed row the operator then cancelled is a decision, not a death.
    """
    if not rows:
        return ""
    again = sum(1 for row in rows
                if str(row.get("status") or "") in ("failed", "expired"))
    done = sum(1 for row in rows if str(row.get("status") or "") == "complete")
    return (f"re-arm history: {len(rows)} row(s) in this answer already carry "
            f"retryAttempt >= 1 - {again} terminal again, {done} completed")


def verb_retry(base: str, token: Optional[str], out, ids=(), statuses=(),
               cap: int = RETRY_CAP, preview: bool = False) -> int:
    """Re-arm dead rows from a bare shell — RT-CLIRETRY.

    `hub retry item-x item-y` or `hub retry --failed [--expired]`. The console has
    had a Retry since RT-RETRY and the batch route since RT-BULK, but the CLI
    could only read: VERBS was status/lanes/tail/attempts/next/replay/bootlog/
    routes/prune/pull/pages/names/throughput/probe, and the only verb that wrote
    anything was `pull` adding a row and `prune` deleting one. The terminal after a
    dead-circuit sweep (retry_item's own measurement: 148 failed, 79 of them
    hub-offline) could count the damage and do nothing about it without a browser.

    Only `failed` and `expired` are offered because only those re-arm —
    retry_item raises `not-retryable: <status>` for cancelled (a deliberate stop),
    complete (bytes on disk) and anything non-terminal (already in the pool), and
    naming one here is a typo worth refusing before a round trip. The status sweep
    is resolved through `/api/jobs?status=`, and a hub older than that filter
    IGNORES an unknown query parameter instead of erroring, so the answer is
    checked rather than trusted: a row of another status in the reply is said out
    loud, and the worst it can do is re-arm a row the operator would have retried
    anyway.
    """
    picked = [str(one).strip() for one in ids if str(one).strip()]
    wanted = [str(one).strip().lower() for one in statuses if str(one).strip()]
    bad = [one for one in wanted if one not in RETRYABLE]
    if bad:
        out(f"hub retry: {','.join(bad)} is not re-armable "
            f"(allowed: {', '.join(RETRYABLE)})")
        return EXIT_BAD_ARGS

    # RT-FINDID: retry is the id-taking verb that WRITES, so it gets the resolver
    # as well — and it gets it BEFORE the POST, because re-arming a row the operator
    # did not mean is a mutation no message can undo. Ambiguity is a refusal with
    # nothing spent; an id that is nowhere is left exactly as typed, so the hub's own
    # `missing` report stays the authority on it.
    row_index: dict = {}
    if picked:
        pair = find_items(base, token, picked)
        if pair:
            answers, scanned = pair
            row_index.update(scanned)
            mapped_ids, mapped_notes, clashes = [], [], []
            for one in picked:
                kind, payload = answers.get(one.strip().lower(),
                                            ("not-found", 0))
                if kind == "ambiguous":
                    clashes.append((one, payload))
                    continue
                if kind == "found" and payload != one:
                    mapped_notes.append(f"{one} -> {payload}")
                    mapped_ids.append(payload)
                else:
                    mapped_ids.append(one)
            if clashes:
                for one, payload in clashes:
                    out(f"hub retry: {one} matches {len(payload)} rows - "
                        f"{', '.join(payload[:5])}"
                        f"{' ...' if len(payload) > 5 else ''}")
                out("hub retry: nothing was re-armed - name the row(s) exactly")
                return EXIT_BAD_ARGS
            for note in mapped_notes:
                out(f"resolved: {note}")
            picked = mapped_ids

    resolved: List[str] = list(dict.fromkeys(picked))
    ignored_filter = False
    # RT-RETRYSIFT: the reply was already "checked rather than trusted", but the
    # check only ever spoke. Measured live 2026-12-16 on hub c90c36647563:
    # `/api/jobs?status=failed` and `/api/jobs?status=expired` each answered the
    # WHOLE table — 863 rows, mix {'complete': 563, 'expired': 180, 'cancelled':
    # 68, 'queued': 15, 'failed': 33, 'downloading': 4} — so `hub retry preview
    # --failed` said "would re-arm 863 row(s)" when 33 are failed, and the write
    # POSTed all of them and took the refusals on the chin (the same shape
    # HERETIC-2 measured: retried 116, refused 540, asked 656). `--failed` means
    # failed, so the rows that are not the status asked for are dropped HERE, and
    # the drop is said out loud with both numbers.
    answered = 0
    kept = 0
    kept_rows: List[dict] = []
    rearm_rows: dict = {}
    for status in dict.fromkeys(wanted):
        code, payload = get(base, token, f"/api/jobs?status={status}"
                            + (f"&limit={cap}" if cap else ""))
        if code == 0:
            out("hub: not listening")
            return EXIT_NO_HUB
        if code in (401, 403):
            out(f"hub: refused "
                f"({(payload or {}).get('code') or code}) - is this the hub's token?")
            return EXIT_NO_TOKEN
        if code != 200 or not isinstance(payload, list):
            out(f"hub retry: /api/jobs answered {code}")
            return EXIT_NO_HUB
        if any(str(row.get("status")) != status for row in payload):
            ignored_filter = True
        answered = max(answered, len(payload))
        for row in payload:
            item_id = str(row.get("itemId") or "").strip()
            if not item_id:
                continue
            # The re-arm population is read from the WHOLE answer, not from the
            # sifted rows: the whole point of the line is that a re-armed row can
            # complete, and `--failed` sifts the completed ones out before they get
            # to say so. Keyed by itemId so asking two statuses cannot count one row
            # twice when the hub ignores the filter and answers everything twice.
            if int(row.get("retryAttempt") or 0) >= 1:
                rearm_rows.setdefault(item_id, row)
            if str(row.get("status") or "") != status:
                continue
            kept += 1
            kept_rows.append(row)
            row_index.setdefault(item_id, row)
            if item_id not in resolved:
                resolved.append(item_id)

    # The note goes BEFORE the "nothing to re-arm" exit, not after it: a hub that
    # ignored the filter can sift itself into an empty answer, and that is exactly
    # the case where `nothing to re-arm` is otherwise indistinguishable from a
    # table with no dead rows in it.
    if ignored_filter:
        names = "/".join(dict.fromkeys(wanted))
        out(f"  note: this hub ignored ?status= (it answered {answered} row(s) per "
            f"request); kept {kept} that are {names} - restart it onto the build "
            "that filters")

    if not resolved:
        out("retry: nothing to re-arm"
            + (f" ({', '.join(dict.fromkeys(wanted))})" if wanted else ""))
        return EXIT_OK

    census = _class_census(kept_rows)
    # The history line is only defensible when the answer actually spans statuses
    # — a hub that filters hands back failed rows alone, where "36 completed" is
    # unobservable rather than false.
    history = (_rearm_history(list(rearm_rows.values()))
               if ignored_filter else "")
    # RT-RETRYDRY: the sweep could only spend what it named. `hub names` grew a
    # preview before its `fix`, and retry is the bigger write of the two -- the
    # measurement that motivated this verb was 148 dead rows, 79 of them hub-offline,
    # all re-armed by one command -- so the same ask-first rule applies: print what
    # WOULD move, with the error class that decides whether it is worth moving, and
    # POST nothing.
    if preview:
        shown = resolved[:10]
        out(f"would re-arm {len(resolved)} row(s):")
        for item_id in shown:
            row = row_index.get(item_id) or {}
            state = str(row.get("status") or "(not in the newest rows)")
            _err = _row_error(row)
            err = f"{_err:<24}" if _err else " " * 24
            size = (_size_column(row.get("bytesDone") or 0, row.get("bytesTotal"))
                    if row else "")
            out(f"  {item_id:<41} {state:<11} {err} {size}")
        if len(resolved) > len(shown):
            out(f"  ... {len(resolved) - len(shown)} more")
        if census:
            out(f"  {census}")
        if history:
            out(f"  {history}")
        if cap and len(resolved) >= cap:
            out(f"  note: capped at {cap} row(s) - the write is capped the same way")
        out("  note: nothing was re-armed - drop `preview` to write")
        return EXIT_OK

    code, body = post(base, token, "/api/retry", {"itemIds": resolved})
    if code == 0:
        out("hub: not listening")
        return EXIT_NO_HUB
    if code in (401, 403):
        out(f"hub: refused ({(body or {}).get('code') or code}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if code != 200:
        out(f"hub retry: HTTP {code} "
            f"{body.get('error') or ''} {body.get('code') or body.get('detail') or ''}".strip())
        return EXIT_NO_HUB

    retried = body.get("retried") or []
    refused = body.get("refused") or []
    missing = body.get("missing") or []
    out(f"retried {len(retried)} row(s) -> queued, refused {len(refused)}, "
        f"missing {len(missing)}, asked {len(resolved)}")
    for row in refused[:5]:
        out(f"  {row.get('itemId')}  {row.get('reason')}")
    if len(refused) > 5:
        out(f"  ... {len(refused) - 5} more refused")
    for item_id in missing[:5]:
        out(f"  {item_id}  no such row")
    if census:
        out(f"  {census}")
    if history:
        out(f"  {history}")
    if cap and len(resolved) >= cap:
        out(f"  note: capped at {cap} row(s) - run it again for the rest")
    return EXIT_OK


def verb_pull(base: str, token: Optional[str], out, url, name=None,
              via: Optional[str] = None) -> int:
    """Queue one URL from a bare shell — RT-PULL, the only verb that adds work.

    Every other verb asks the hub a question, or writes about a row that is
    already there (`next` marks, `prune` clears, `names fix` renames), because
    the token lives in the OS credential store and the shell could at least
    read. Putting a URL IN has only
    ever been reachable through the extension or a browser tab, so a shell could
    ask anything but tell the hub nothing. This POSTs /enqueue with one item and
    reports what the hub decided to call the file — it does not wait for the
    pull, because "safe even if slow" is a reason to hand the wait to the worker
    pool, not a reason to block a command line.
    """
    target = str(url or "").strip()
    if not target.startswith(("http://", "https://")):
        out(f"hub pull: {target!r} is not an http(s) URL — the hub will not guess "
            "a scheme, and a .onion name needs no scheme to fail differently")
        return EXIT_BAD_ARGS
    item_id = "item-" + secrets.token_hex(4)
    item = {"itemId": item_id, "url": target, "laneTag": "server-safe", "priority": 50}
    stem = str(name).strip() if name else ""
    if stem:
        item["namingHint"] = stem
    # RT-PULLVIA: name the exit from the shell. Until now `hub pull` could only accept
    # whatever the hub's environment happened to say, so "put THIS one down the Tor
    # exit" needed an environment edit and a restart -- and the operator's Tor lane is
    # exactly the one where one URL at a time is the normal unit of work.
    #
    # `--tor` deliberately does NOT invent an address. The CLI does not know the hub's
    # port, and guessing 9055 on a machine that also runs a Tor at 9150 and another at
    # 19050 would name an exit that is not the hub's. So the hub is asked (its /health
    # already publishes `egress.socksProxy`, RT-POSTURE) and the value it answers is the
    # value sent -- the same rule `hub lanes` follows for DEMOTE_AFTER: the threshold
    # lives in the hub, so a second copy here would be a second opinion.
    # `--via host:port` is the override for a sender that knows better, and says so.
    exit_note = None
    if via is not None:
        wanted = str(via).strip()
        if wanted.lower() == "tor":
            health_status, health = get(base, token, "/health")
            if health_status == 0:
                out("hub: not listening")
                return EXIT_NO_HUB
            if health_status in (401, 403):
                out(f"hub: refused ({health.get('code') or health_status}) "
                    "- is this the hub's token?")
                return EXIT_NO_TOKEN
            posture = health.get("egress") if isinstance(health, dict) else None
            if not isinstance(posture, dict):
                out("hub pull: this hub does not report an egress posture - restart it "
                    "onto the current build, or name the exit with --via host:port")
                return EXIT_NO_HUB
            socks = str(posture.get("socksProxy") or "").strip()
            if not socks:
                # Fail closed: --tor is an IP-hygiene request, and the quiet alternative
                # is to queue the row, call it a Tor pull in the reply, and send the bytes
                # down the home line -- which is the exact failure mode RT-PROXYCOL was
                # written about.
                out("hub pull: --tor needs an exit, and this hub has none set "
                    "(ABL_HUB_SOCKS_PROXY) - nothing was queued; start the exit or pass "
                    "--via host:port")
                return EXIT_BAD_ARGS
            item["proxy"] = socks
            exit_note = f"via {socks} (the hub's own exit)"
        else:
            item["proxy"] = wanted
            exit_note = f"via {wanted} (named by you, not proven by the hub)"
    # RT-PULLROOT: no downloadRoot on purpose. Null is the hub's own library
    # root, and jobs._subdir_for() drops a proxied item into Tor/ beneath it.
    # The first version of this verb hard-coded "Downloads", and because the
    # hub treats downloadRoot as a subdir of its root, the first live CLI pull
    # landed in A:\Downloads\Ablierated\Downloads\ — a folder the operator's
    # library is not in, and the Tor/ rule never fired (measured 2026-12-16).
    payload = {"jobId": f"cli-{item_id}", "items": [item], "source": "cli"}
    status, body = post(base, token, "/enqueue", payload)
    if status == 0:
        out("hub: not listening")
        return EXIT_NO_HUB
    if status in (401, 403):
        out(f"hub: refused ({body.get('code') or status}) - is this the hub's token?")
        return EXIT_NO_TOKEN
    if status != 200:
        out(f"hub pull: HTTP {status} {body.get('error') or ''} {body.get('detail') or ''}".strip())
        return EXIT_NO_HUB
    rows = body.get("items") or []
    row = rows[0] if rows else {}
    # RT-PULLVIA: the folder is READ off the hub's answer instead of asserted. "into the
    # library root" was a guess about routing that RT-PROXYCOL had already made false:
    # on a hidden-pull hub every clearnet row rides the exit and lands in Tor/, while
    # this line kept saying root — so the one number the operator could not see without
    # opening the folder was the one the CLI stated as fact. An older hub that answers
    # without partPath gets "folder not reported", which is true, not the old guess.
    part = str(row.get("partPath") or "").strip()
    folder = re.sub(r"[\\/][^\\/]*$", "", part) if part else ""
    landing = f"into {folder}" if folder else "folder not reported by this hub"
    out(f"queued {item_id}  {target}")
    if exit_note:
        out(f"  {exit_note}")
    out(f"  as {row.get('finalName') or '(name pending)'} · status {row.get('status') or '?'} · "
        f"{landing}{' · duplicate' if body.get('duplicate') else ''}"
        f"{'' if stem else ' · named from the URL (pass [name] to choose the stem)'}")
    out("  watch it with `hub tail`, the attempt trail with `hub attempts <itemId>`")
    return EXIT_OK
USAGE = "usage: python -m hub.cli <verb> [args]"


def main(argv: Optional[List[str]] = None, out=print) -> int:
    """Entry point for `python -m hub.cli`.

    RT-CLIGUARD. The module was import-only: it ended at the last verb function
    with no `main()` and no `if __name__ == "__main__"`, so `python -m hub.cli
    status` imported the file, ran nothing, printed NOTHING and exited **0**
    (measured: 0 bytes of stdout, rc 0, for a verb and for a bare call alike).
    Silence with a zero exit is the worst answer a status tool can give — an
    operator reads it as "the hub answered, and the answer is empty". The `hub`
    console script never showed this because it points at `hub.__main__:main`,
    which intercepts a verb before argparse.

    Bare `python -m hub.cli` asks the default question (`status`) instead of
    booting a server, and that is the one difference from a bare `hub`: the
    server and its argparse flags belong to `hub.__main__`, and a client module
    starting a second hub is the louder surprise, not the quieter one.
    """
    args = list(sys.argv[1:] if argv is None else argv)
    if args and str(args[0]).strip().lower() in HELP_WORDS:
        out(f"{USAGE}   verbs: {', '.join(VERBS)}")
        out("       the token comes from the OS credential store, "
            "the port from hub/config.json")
        # RT-HELPVERBS: a verb list is not a manual. The shapes come from
        # VERB_ARGS, which is pinned to VERBS by a test, so a verb added without
        # an argument shape goes red rather than quietly undiscoverable.
        for verb in VERBS:
            out(_verb_line(verb))
        out("       `hub <verb> -h` prints one line; hub lanes census reads the "
            "whole lane ledger")
        return EXIT_OK
    return run(args, out=out)


if __name__ == "__main__":
    raise SystemExit(main())
