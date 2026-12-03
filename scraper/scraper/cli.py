"""``scraper`` command line.

The only command is ``doctor``: it prints the policy grant table, the
governor's live budget state, session-bank health, and which widepipe toolkit
the seam actually bound, so an operator can see what the package is permitted to
do, how much of each budget is left, which sessions are loaded, and where the
last enumeration stopped and why, before it does anything.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence

from .core import budget as budget_mod
from .core import policy
from .core.state import State, default_state_path
from .core.targets import LOOPBACK, SUBSCRIBED, UNKNOWN, allowlist_path
from .enumeration.halt import LEDGER_PREFIX
from .session.bank import READER_LIBRARY, SessionBank, browser_cookie3_available
from .toolkit import toolkit_report

__all__ = ["main", "doctor_report"]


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
        if not halts:
            out.append("  no halts recorded")
        for key, value in halts:
            reason = value.get("reason") or "?"
            position = value.get("position") or "unknown position"
            out.append(f"  {key}  {reason} at {position}")
    out.append("")
    out.append("toolkit (widepipe)")
    for key, value in toolkit_report().items():
        out.append(f"  {key}: {value}")
    out.append("")
    out.append(f"allowlist: {allowlist_path()}")
    return "\n".join(out)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="scraper", description="media URL discovery engine")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("doctor", help="print grants, budget state, session health, last run")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    if args.command == "doctor":
        print(doctor_report())
        return 0
    return 2


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
