"""``scraper`` command line.

The only command in Group 1 is ``doctor``: it prints the policy grant table and
the governor's live budget state so an operator can see what the package is
permitted to do and how much of each budget is left before it does anything.
Session health and the last-run ledger join this output as their groups land.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence

from .core import budget as budget_mod
from .core import policy
from .core.targets import LOOPBACK, SUBSCRIBED, UNKNOWN, allowlist_path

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
