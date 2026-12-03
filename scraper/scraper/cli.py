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
"""

from __future__ import annotations

import argparse
import re
import sys
from collections.abc import Sequence
from urllib.parse import urlsplit

from .core import budget as budget_mod
from .core import policy
from .core.state import State, default_state_path
from .core.targets import LOOPBACK, SUBSCRIBED, UNKNOWN, allowlist_path, load_targets
from .enumeration.halt import LEDGER_PREFIX
from .run import RUN_LEDGER_PREFIX, DiscoveryRun, RunReport
from .session.bank import READER_LIBRARY, SessionBank, browser_cookie3_available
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
    out.append("budget state")
    governor = budget_mod.Governor()
    out.append(f"  default policy: {governor.policy.pages_per_min} pages/min, "
               f"{governor.policy.probes_per_day} probes/day, "
               f"{governor.policy.bytes_per_day} bytes/day")
    state = governor.state()
    if not state:
        out.append("  no spend recorded")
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
    if report.by_technique:
        width = max(len(name) for name in report.by_technique)
        for technique, count in sorted(report.by_technique.items()):
            out.append(f"           {technique:<{width}} {count}")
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


def run_command(args: argparse.Namespace) -> int:
    """Discover from one seed and write the manifest pair the pipeline reads."""
    targets = load_targets(args.targets) if args.targets else None
    state = None if args.fresh else State(default_state_path())
    try:
        run = DiscoveryRun(targets, state=state, max_pages=args.max_pages)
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
    print(f"manifest  {manifest}")
    print(f"sidecar   {sidecar}")
    return 0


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
        "--targets", default=None, help="path to a targets.toml allowlist override"
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    if args.command == "doctor":
        print(doctor_report())
        return 0
    if args.command == "run":
        return run_command(args)
    return 2


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
