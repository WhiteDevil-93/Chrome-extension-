"""hub CLI — the verbs a bare shell can ask at 2am (RT-CLI).

Every hub route except the shell itself is bearer-gated, which is the right
answer to a shared loopback and the wrong answer for a terminal: `curl
/health` from a shell returns 401 `bad-token`, so the operator's only working
client was the extension or the console tab. The token is not in config.json
either — it lives in the OS credential store — so "just curl it" is not a
sentence that survives contact with this hub.

Three verbs, all read-only, all resolving the token themselves:

    hub status            health + the table-wide shape in one screen
    hub lanes [host ...]  which lanes the hub currently trusts, for the hosts it
                          just worked (the host list comes from the newest rows)
    hub tail [N]          the newest N rows, one per line

They deliberately do NOT go through the browser or the extension: the point is
to ask the running hub a question when the browser is the thing you are trying
not to touch. Exit codes are stable — 0 answered, 2 no token to ask with, 4 the
hub is not listening — because a verb you cannot test from a script is a
print statement.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Iterable, List, Optional, Tuple

from hub.__main__ import HUB_TOKEN_SERVICE, HUB_TOKEN_ACCOUNT, _keychain_get, load_config

DEFAULT_PORT = 18790
VERBS = ("status", "lanes", "tail")
NEWEST_HOSTS_SCAN = 80      # rows `hub lanes` reads to find the hosts it just worked
EXIT_OK = 0
EXIT_NO_TOKEN = 2
EXIT_NO_HUB = 4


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


def newest_hosts(base: str, token: Optional[str], limit: int = 6) -> Optional[List[str]]:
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
    summary_status, summary = get(base, token, "/api/summary")
    if summary_status == 200 and isinstance(summary, dict) and summary:
        counts = summary.get("statusCounts") or {}
        order = ["queued", "connecting", "downloading", "resuming", "paused",
                 "complete", "expired", "failed", "cancelled"]
        bits = [f"{counts[name]} {name}" for name in order if counts.get(name)]
        bits += [f"{count} {name}" for name, count in counts.items()
                 if name not in order and count]
        out(f"table {summary.get('total', '?')}: " + (", ".join(bits) or "empty"))
        backlog = summary.get("activeBacklog")
        out(f"backlog {backlog}  to present {summary.get('toPresent', '?')}  "
            f"at browser {summary.get('atBrowser', '?')}")
        if summary.get("oldestUnpresentedAgeSec") is not None:
            out(f"oldest URL waiting for a browser: {_human_uptime(summary['oldestUnpresentedAgeSec'])}")
        reasons = summary.get("reasons") or []
        for row in reasons[:3]:
            out(f"  {row.get('status')} {row.get('errorClass')}"
                f"/{row.get('errorCode') or '-'} x{row.get('count')}")
    elif summary_status in (404, 405):
        # The running hub predates /api/summary; say so instead of printing a
        # blank line and letting the operator wonder whether the queue is empty.
        out("table shape: this hub has no /api/summary - restart it onto the current build")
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
            out(f"{host}: no lane memory yet")
            continue
        parts = [f"{name} {state.get('ok', 0)}ok/{state.get('fail', 0)}fail"
                 f"{'/' + str(state.get('status')) if state.get('status') else ''}"
                 for name, state in lanes.items()]
        out(f"{host}: " + ";  ".join(parts))
    return EXIT_OK if asked_any else EXIT_NO_TOKEN


def verb_tail(base: str, token: Optional[str], out, count: int = 15) -> int:
    # Bounded on purpose: pulling the whole history to print fifteen lines was
    # 546 KB at 742 rows, and a terminal at 2am should not wait for the archive.
    status, rows = get(base, token, f"/api/jobs?limit={count}")
    if status == 0:
        out("tail: hub not listening")
        return EXIT_NO_HUB
    if status != 200 or not isinstance(rows, list):
        out(f"tail: refused ({status})")
        return EXIT_NO_TOKEN
    for row in rows[:count]:
        name = row.get("finalName") or row.get("itemId") or "?"
        done, total = row.get("bytesDone") or 0, row.get("bytesTotal")
        size = _human_bytes(done) + (f"/{_human_bytes(total)}" if total else "")
        error = f" {row.get('errorClass')}/{row.get('errorCode')}" if row.get("errorClass") else ""
        out(f"{str(row.get('status')):<11} {size:>18}  {str(name)[:58]}{error}")
    summary_status, summary = get(base, token, "/api/summary")
    if summary_status == 200 and isinstance(summary, dict) and "total" in summary:
        out(f"(newest {len(rows)} of {summary['total']} rows in the table)")
    else:
        # A hub older than /api/summary also ignores ?limit, so len(rows) here is
        # the whole table — say that instead of implying the tail was short.
        out(f"({len(rows)} rows in /api/jobs - this hub predates /api/summary)")
    return EXIT_OK


def run(argv: List[str], base: Optional[str] = None, token: Optional[str] = None,
        out=print) -> int:
    """Entry point for `hub status|lanes|tail`. Returns an exit code."""
    verb = argv[0] if argv else "status"
    if verb not in VERBS:
        out(f"hub: unknown verb {verb!r} (expected one of {', '.join(VERBS)})")
        return EXIT_NO_TOKEN
    base = base or resolve_base()
    if token is None:
        token = _keychain_get()
        if not token:
            out("hub: no token to ask with (credential store empty - "
                f"{HUB_TOKEN_SERVICE}/{HUB_TOKEN_ACCOUNT})")
            return EXIT_NO_TOKEN
    if verb == "status":
        return verb_status(base, token, out)
    if verb == "lanes":
        hosts = argv[1:] or None
        return verb_lanes(base, token, out, hosts=hosts)
    count = 15
    if len(argv) > 1:
        try:
            count = max(1, int(argv[1]))
        except ValueError:
            out(f"hub tail: {argv[1]!r} is not a number")
            return EXIT_NO_TOKEN
    return verb_tail(base, token, out, count=count)
