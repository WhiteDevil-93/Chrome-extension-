#!/usr/bin/env python3
"""expectation_gate.py — assess a repo by its expectations, not its test count.

The metric this repo (and any repo with an EXPECTATIONS.md) is judged by:

  For every stated expectation, does the suite (a) OWN it — a command that goes
  red when it breaks, (b) SATISFY it right now, and (c) is FALSIFIABLE — a
  planted violation that demonstrably reddens that owner?

"A green suite" answers none of those. This does. A repo passes only when every
expectation is owned, satisfied and falsifiable; anything else is a flag, no
matter how many tests pass.

Usage:
  python scripts/expectation_gate.py            # ownership + satisfaction
  python scripts/expectation_gate.py --plants   # + falsification (mutates the
                                                # tree, restores it via git)

The ledger is EXPECTATIONS.md. Each `## E<n> — <title>` block declares:
  - Owner:         a shell command that exits 0 while the expectation holds.
  - Owner kind:    assert | measure  (measure owners print numbers, assert
                   none, so they cannot go red — never falsifiable yet).
  - Plant command: a shell command that breaks the expectation, runs the owner,
                   and exits with the owner's code (non-zero = caught). NONE
                   when no falsification exists yet.

Requires a clean tracked tree: plants mutate the working copy and are restored
with `git checkout -- .` after each run.
"""

import re
import subprocess
import sys
from pathlib import Path

# The ledger's em-dashes are UTF-8; a cp1252 console otherwise renders them as
# '?', which reads as corruption in the very report meant to expose one.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
LEDGER = ROOT / "EXPECTATIONS.md"


def sh(cmd: str) -> int:
    # Suites print UTF-8 (em-dashes in test names, the ledger's own prose); a
    # cp1252 locale decode of that output raises mid-run and reads as a crash.
    return subprocess.run(cmd, shell=True, cwd=ROOT,
                          capture_output=True, text=True,
                          encoding="utf-8", errors="replace").returncode


def parse_ledger(text: str):
    expectations = []
    for block in re.split(r"\n## ", text)[1:]:
        lines = block.splitlines()
        title = lines[0].strip()
        eid = title.split(" ")[0]

        def field(name, block=block):
            m = re.search(rf"^- {name}:\s*(.+?)\s*$", block, re.MULTILINE)
            if not m:
                return None
            value = m.group(1).strip().strip("`")
            return None if value.upper() == "NONE" else value

        expectations.append({
            "id": eid,
            "title": title,
            "owner": field("Owner"),
            "owner_kind": (field("Owner kind") or "assert").lower(),
            "plant": field("Plant command"),
        })
    return expectations


def tree_clean() -> bool:
    return sh("git diff --quiet && git diff --cached --quiet") == 0


def restore():
    sh("git checkout -- .")


def main() -> int:
    run_plants = "--plants" in sys.argv[1:]

    if not LEDGER.exists():
        print("no EXPECTATIONS.md — this repo is assessed by nothing but its "
              "test count. Write the ledger first.")
        return 2
    if not tree_clean():
        print("tree is dirty — the gate restores plants via git; commit or "
              "stash first.")
        return 2

    expectations = parse_ledger(LEDGER.read_text(encoding="utf-8"))
    if not expectations:
        print("ledger parsed to zero expectations — check the format.")
        return 2

    rows = []
    all_met = True
    for exp in expectations:
        owned = exp["owner"] is not None
        satisfied = owned and sh(exp["owner"]) == 0

        falsifiable = False
        fals_note = ""
        if not owned:
            fals_note = "no owner"
        elif exp["owner_kind"] == "measure":
            fals_note = "measures only — cannot go red"
        elif not run_plants:
            fals_note = "declared, not run"
            falsifiable = None  # unknown, not failed
        elif exp["plant"] is None:
            fals_note = "no plant declared"
        else:
            plant_rc = sh(exp["plant"])
            restore()
            falsifiable = plant_rc != 0
            fals_note = ("owner reddened on the planted violation"
                         if falsifiable else
                         "PLANT DID NOT REDDEN THE OWNER — expectation is "
                         "unowned in practice")

        met = owned and satisfied and falsifiable is not False
        if not met:
            all_met = False
        rows.append((exp, owned, satisfied, falsifiable, fals_note, met))

    width = max(len(r[0]["title"]) for r in rows)
    print(f"{'expectation'.ljust(width)}  owned  satisfied  falsifiable")
    for exp, owned, satisfied, falsifiable, note, met in rows:
        mark = "ok  " if met else "FLAG"
        fals = {True: "yes", False: "no", None: "?"}[falsifiable]
        print(f"{mark} {exp['title'].ljust(width)}  "
              f"{'yes' if owned else 'NO ':^5}  "
              f"{'yes' if satisfied else 'NO ':^9}  "
              f"{fals:^11}  {note}")

    owned_n = sum(1 for r in rows if r[1])
    sat_n = sum(1 for r in rows if r[2])
    fals_n = sum(1 for r in rows if r[3] is True)
    print()
    print(f"EOF {owned_n}/{len(rows)} owned · {sat_n}/{len(rows)} satisfied · "
          f"{fals_n}/{len(rows)} falsifiable")
    if all_met:
        if fals_n == len(rows):
            print("verdict: every expectation owned, satisfied and falsifiable.")
        else:
            # met == True only means "nothing flagged": without --plants a
            # falsifiable verdict is unknown, not proven. The old wording
            # claimed falsifiability it had never tested.
            print("verdict: every expectation owned and satisfied; "
                  "falsifiability not verified in this run (pass --plants).")
        return 0
    flags = [r[0]["id"] for r in rows if not r[5]]
    print(f"verdict: FLAGGED — {', '.join(flags)} not fully owned/satisfied/"
          f"falsifiable. Test count is not the metric.")
    return 1


if __name__ == "__main__":
    sys.exit(main())