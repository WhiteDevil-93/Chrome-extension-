"""``scraper`` command line.

``doctor`` prints the policy grant table, the governor's live budget state,
session-bank health, and which widepipe toolkit the seam actually bound, so an
operator can see what the package is permitted to do, how much of each budget is
left, which sessions are loaded, and where the last run or sweep stopped and
why, before it does anything.

``run`` is the discovery loop with its one door: a seed URL in, a widepipe
manifest pair out. It resumes from the state file by default — a second run over
the same seed reads nothing it already settled — and exits non-zero when the run
evidenced no media at all, because a named halt with no file is a result the
operator has to see, not a success.

``dedup`` reads and amends the index of assets this machine already has. A run
can only report what it handed off, which is not the same claim as "the bytes are
here"; this is where the acquisition side, or the operator, says what landed —
and where an entry that turned out to be wrong is forgotten.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from urllib.parse import urlsplit

from .core import budget as budget_mod
from .core import policy
from .core.state import State, default_state_path
from .core.targets import LOOPBACK, SUBSCRIBED, UNKNOWN, allowlist_path, load_targets
from .enumeration.halt import LEDGER_PREFIX
from .output import COMPLETE, FAILED, QUEUED, DedupStore, default_dedup_path
from .run import RUN_LEDGER_PREFIX, DiscoveryRun, RunReport
from .session.bank import READER_LIBRARY, SessionBank, browser_cookie3_available
from .session.rider import SessionRider
from .toolkit import toolkit_report

__all__ = ["main", "doctor_report", "report_text"]


def doctor_report() -> str:
    """The doctor's whole output as text, so tests can assert on it verbatim."""
    out: list[str] = []
    out.append("grant table")
    table = policy.grant_table()
    width = max(len(name) for name in table)
    for cls in (LOOPBACK, SUBSCRIBED, UNKNOWN):
        row = table[cls]
        out.append(f"  {cls:<{width}}  {row['reason']}")
        out.append(f"  {'':<{width}}  {', '.join(row['allowed'])}")
    out.append("")
    out.append("budget state (this process only; governor spend is not persisted)")
    governor = budget_mod.Governor()
    out.append(f"  default policy: {governor.policy.pages_per_min} pages/min, "
               f"{governor.policy.probes_per_day} probes/day, "
               f"{governor.policy.bytes_per_day} bytes/day")
    state = governor.state()
    if not state:
        out.append("  no spend recorded in this process")
    for host, kinds in state.items():
        out.append(f"  {host}  " + "  ".join(f"{kind}={kinds[kind]:g}" for kind in sorted(kinds)))
    out.append("")
    out.append("session health")
    absent = f"absent (pip install {READER_LIBRARY})"
    out.append(f"  browser reader: {'available' if browser_cookie3_available() else absent}")
    rows = SessionBank().health()
    if not rows:
        out.append("  no sessions imported")
    for row in rows:
        out.append(
            f"  {row['host']}  {row['status']}  {row['source']}  cookies={row['cookie_count']}"
        )
    out.append("")
    out.append("last run")
    state_path = default_state_path()
    if not state_path.exists():
        out.append(f"  no state file at {state_path}")
    else:
        with State(state_path) as state:
            halts = sorted(
                (key, value) for key, value in state.kv_all(LEDGER_PREFIX).items()
                if isinstance(value, dict)
            )
            runs = sorted(
                (key, value) for key, value in state.kv_all(RUN_LEDGER_PREFIX).items()
                if isinstance(value, dict)
            )
        if not halts:
            out.append("  no halts recorded")
        for key, value in halts:
            reason = value.get("reason") or "?"
            position = value.get("position") or "unknown position"
            out.append(f"  {key}  {reason} at {position}")
        for key, value in runs:
            out.append(
                f"  {key}  {value.get('halt', '?')}  "
                f"pages={value.get('pages_read', 0)}  items={value.get('items', 0)}"
            )
        if not runs:
            out.append("  no discovery runs recorded")
    out.append("")
    out.append("dedup index")
    dedup_path = default_dedup_path()
    if not dedup_path.exists():
        # Reading the index must not create it, exactly as with the state file:
        # "never ran" and "ran and remembered nothing" are different sentences.
        out.append(f"  no index at {dedup_path}")
    else:
        with DedupStore(dedup_path) as store:
            counts = store.counts()
            pruned = store.prune()
        out.append(
            f"  {dedup_path}  total={counts['total']}  "
            + "  ".join(f"{name}={count}" for name, count in sorted(counts.items())
                         if name not in ("total", "expired"))
        )
        if pruned["expired"] or pruned["trimmed"]:
            out.append(
                f"  pruned now: expired={pruned['expired']} trimmed={pruned['trimmed']}"
            )
    out.append("")
    out.append("toolkit (widepipe)")
    for key, value in toolkit_report().items():
        out.append(f"  {key}: {value}")
    out.append("")
    out.append(f"allowlist: {allowlist_path()}")
    return "\n".join(out)


def report_text(report: RunReport) -> str:
    """One discovery run's report as text, so tests can assert on it verbatim."""
    out = [
        f"seed      {report.seed}",
        f"pages     {report.pages_read} read, {report.pages_refused} refused",
        f"findings  {report.findings}",
    ]
    if report.refusals:
        breakdown = " ".join(
            f"{reason}={count}" for reason, count in sorted(report.refusals.items())
        )
        out.insert(2, f"reasons   {breakdown}")
    if report.by_technique:
        width = max(len(name) for name in report.by_technique)
        for technique, count in sorted(report.by_technique.items()):
            out.append(f"           {technique:<{width}} {count}")
    out.append(
        f"assets    {report.items} handed off, {report.deduped} already known, "
        f"{report.stale_signed} stale-signature, {report.refreshed} re-tokened"
    )
    out.append(
        f"halt      {report.halt}" + (f"  ({report.detail})" if report.detail else "")
    )
    return "\n".join(out)


def default_name(seed_url: str) -> str:
    """A basename out of the seed's own host and first path segment."""
    parts = urlsplit(seed_url)
    host = (parts.hostname or "seed").lower()
    segments = [segment for segment in parts.path.split("/") if segment]
    label = "-".join([host, *segments[:1]])
    return re.sub(r"[^A-Za-z0-9._-]+", "-", label).strip("-.") or "seed"


def _read_api_records(path: str | None) -> list[object] | None:
    """Load a recorded-requests file, or None when the flag was not given.

    Accepts a JSON array of {url, method?, referer?} objects or bare URL strings;
    a bad file is a loud error, not a silent empty replay.
    """
    if path is None:
        return None
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, list):
        msg = f"{path}: expected a JSON array of recorded requests"
        raise SystemExit(msg)
    return data


def run_command(args: argparse.Namespace) -> int:
    """Discover from one seed and write the manifest pair the pipeline reads."""
    targets = load_targets(args.targets) if args.targets else None
    rider = None
    if args.cookies:
        bank = SessionBank()
        bank.register_file(args.url, args.cookies)
        rider = SessionRider(bank, targets)
    state = None if args.fresh else State(default_state_path())
    # On by default, and reversible: the index only ever suppresses an asset it
    # can point at on disk, so a wrong entry costs a re-download, not a lost one.
    dedup = None if args.no_dedup else DedupStore(default_dedup_path())
    try:
        run = DiscoveryRun(
            targets,
            rider=rider,
            state=state,
            max_pages=args.max_pages,
            dedup=dedup,
            refresh_signatures=args.refresh_signatures,
            scroll=args.scroll,
            api_records=_read_api_records(args.api_records),
        )
        result = run.discover(args.url)
        print(report_text(result.report))
        if not result.items:
            # Nothing evidenced: no file, and a non-zero exit so a script notices.
            print("no media evidenced; nothing written")
            return 3
        name = args.name or default_name(args.url)
        manifest, sidecar = run.emit(
            args.out, name, result.items, fmt=args.format, live=args.live
        )
    finally:
        if state is not None:
            state.close()
        if dedup is not None:
            dedup.close()
    print(f"manifest  {manifest}")
    print(f"sidecar   {sidecar}")
    return 0


def dedup_report_text(store: DedupStore, *, limit: int, include_expired: bool) -> str:
    rows = store.rows(limit=limit, include_expired=include_expired)
    counts = store.counts()
    out = [
        f"index   {store.path}",
        f"entries total={counts['total']}  "
        + "  ".join(f"{name}={count}" for name, count in sorted(counts.items())
                     if name not in ("total", "expired"))
        + f"  expired={counts['expired']}",
    ]
    if not rows:
        out.append("  nothing the next run would skip")
    for row in rows:
        evidence = f"{row.size}B" if row.size else "no size"
        out.append(
            f"  {row.status:<9}{evidence:>9}  {row.path or 'no path'}  {row.key}"
        )
    return "\n".join(out)


def dedup_command(args: argparse.Namespace) -> int:
    """Read and amend the dedup index. Every write here is a claim about this disk."""
    with DedupStore(args.index or default_dedup_path()) as store:
        if args.dedup_command == "list":
            print(dedup_report_text(store, limit=args.limit, include_expired=args.all))
            return 0
        if args.dedup_command == "remember":
            entry = store.remember(
                args.url,
                content_hash=args.hash,
                size=args.size,
                path=args.file,
                status=args.status,
            )
            print(f"remembered  {entry.key}")
            size = "none" if entry.size is None else entry.size
            print(f"  status={entry.status}  kind={entry.kind}")
            print(f"  path={entry.path or 'none'}  size={size}")
            if args.status == COMPLETE and not entry.has_artifact:
                # The claim was "complete"; the evidence was nothing, so the index
                # stored the weaker truth rather than a status no read honours.
                print(f"  note: recorded as {entry.status} — no --file and --size to point at")
            return 0
        if store.forget(args.url):
            print(f"forgot  {args.url}")
            return 0
        print(f"nothing stored for {args.url}")
        return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="scraper", description="media URL discovery engine")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("doctor", help="print grants, budget state, session health, last run")
    run_parser = sub.add_parser(
        "run", help="discover media from one seed URL and emit a widepipe manifest"
    )
    run_parser.add_argument("url", help="the page to start from")
    run_parser.add_argument("--out", default=".", help="directory for the manifest pair")
    run_parser.add_argument(
        "--name", default=None, help="basename for the pair (default: from the seed URL)"
    )
    run_parser.add_argument(
        "--max-pages", type=int, default=25, help="cap on pages this run may read"
    )
    run_parser.add_argument(
        "--format", choices=("hls", "dash"), default="hls", help="manifest format"
    )
    run_parser.add_argument(
        "--live", action="store_true", help="mark the manifest as a live stream"
    )
    run_parser.add_argument(
        "--fresh", action="store_true", help="ignore the resume state file for this run"
    )
    run_parser.add_argument(
        "--no-dedup",
        action="store_true",
        help="ignore the dedup index: list every asset found, known or not",
    )
    run_parser.add_argument(
        "--refresh-signatures",
        action="store_true",
        help="re-read a page to replace an expired signed URL, instead of handing it off",
    )
    run_parser.add_argument(
        "--targets", default=None, help="path to a targets.toml allowlist override"
    )
    run_parser.add_argument(
        "--scroll",
        action="store_true",
        help="drive same-host load-more feeds the seed prints (opt-in)",
    )
    run_parser.add_argument(
        "--api-records",
        default=None,
        metavar="FILE",
        help="JSON array of recorded GETs to replay ({url,method?,referer?} or bare URLs)",
    )
    run_parser.add_argument(
        "--cookies",
        default=None,
        metavar="FILE",
        help="Netscape or JSON cookie file for the seed host",
    )

    dedup_parser = sub.add_parser(
        "dedup", help="list, add to, or forget the index of assets this machine has"
    )
    dedup_sub = dedup_parser.add_subparsers(dest="dedup_command", required=True)
    dedup_list = dedup_sub.add_parser("list", help="print what the index holds (default read)")
    dedup_list.add_argument("--limit", type=int, default=50, help="rows to print")
    dedup_list.add_argument(
        "--all", action="store_true", help="include entries already past their TTL"
    )
    dedup_remember = dedup_sub.add_parser(
        "remember", help="record an asset this machine has or was queued for"
    )
    dedup_remember.add_argument("url")
    dedup_remember.add_argument(
        "--file", default=None, help="where the bytes are; without it nothing gets skipped"
    )
    dedup_remember.add_argument("--size", type=int, default=None, help="bytes on disk")
    dedup_remember.add_argument(
        "--hash", default=None, help="content hash of the bytes, e.g. sha256:..."
    )
    dedup_remember.add_argument(
        "--status",
        choices=(COMPLETE, QUEUED, FAILED),
        default=COMPLETE,
        help=f"what to claim (default: {COMPLETE}; only {COMPLETE} suppresses a re-discovery)",
    )
    dedup_forget = dedup_sub.add_parser("forget", help="drop an entry, e.g. a bad relocate")
    dedup_forget.add_argument("url")
    # ``--index`` on the leaves only: argparse lets a subparser's default land
    # over the parent's value, so one flag on both levels reads as a flag that
    # silently ignored what the operator typed.
    for leaf in (dedup_list, dedup_remember, dedup_forget):
        leaf.add_argument(
            "--index", default=None, help="index file (default: beside the state file)"
        )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    if args.command == "doctor":
        print(doctor_report())
        return 0
    if args.command == "run":
        return run_command(args)
    if args.command == "dedup":
        return dedup_command(args)
    return 2


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
