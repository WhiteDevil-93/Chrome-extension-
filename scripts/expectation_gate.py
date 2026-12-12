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

Plants run in a throwaway `git worktree` at HEAD, so an interrupted run cannot
leave the real tree half-planted. `node_modules` is junctioned in (plants that
run jest need it); the copy is removed afterwards, `--keep` leaves it for
inspection. `--in-tree` keeps the old behaviour and mutates the working copy.

A dirty tree is allowed in copy mode (HEAD is what gets planted), but it warns:
the result then describes HEAD, not the working copy.
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# The ledger's em-dashes are UTF-8; a cp1252 console otherwise renders them as
# '?', which reads as corruption in the very report meant to expose one.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
LEDGER = ROOT / "EXPECTATIONS.md"
WORK = ROOT


def sh(cmd: str, cwd: Path | None = None) -> int:
    # Suites print UTF-8 (em-dashes in test names, the ledger's own prose); a
    # cp1252 locale decode of that output raises mid-run and reads as a crash.
    # MSYS path conversion rewrites `/s/a/b/` style sed expressions into drive
    # paths when the shell is cmd.exe; off, plants stay POSIX-shaped.
    env = dict(os.environ, MSYS2_ARG_CONV_EXCL="*", ABLIERATED_KEYS_DIR=str(ROOT / "keys"))
    return subprocess.run(cmd, shell=True, cwd=cwd or WORK, env=env,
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


def restore(cwd: Path) -> None:
    sh("git checkout -- .", cwd)
    if cwd != ROOT:
        # only in the throwaway copy: in-tree clean would eat the user's
        # untracked files. node_modules is a link and must survive.
        sh("git clean -fd -e node_modules -q", cwd)


def status(cwd: Path) -> str:
    r = subprocess.run("git status --porcelain", shell=True, cwd=cwd,
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace")
    return r.stdout


def make_worktree() -> Path:
    tmp = Path(tempfile.mkdtemp(prefix="expect-gate-"))
    if sh(f'git worktree add --detach "{tmp}" HEAD') != 0:
        shutil.rmtree(tmp, ignore_errors=True)
        raise SystemExit("could not create the throwaway worktree")

    # The copy must reflect the working tree, not HEAD: an uncommitted owner or
    # plant would otherwise be tested against stale code and read as falsified.
    # bytes, not text: a --binary patch decoded through a cp1252 console no
    # longer applies ("diff header lacks filename information").
    dirty = subprocess.run("git diff HEAD --binary", shell=True, cwd=ROOT,
                           capture_output=True)
    if dirty.stdout.strip():
        apply = subprocess.run("git apply --whitespace=nowarn -", shell=True,
                               cwd=tmp, input=dirty.stdout, capture_output=True)
        if apply.returncode != 0:
            print("warning: could not apply the working diff to the copy: "
                  + apply.stderr.decode("utf-8", "replace").strip()[:200])
    untracked = subprocess.run("git ls-files --others --exclude-standard", shell=True,
                               cwd=ROOT, capture_output=True, text=True,
                               encoding="utf-8", errors="replace").stdout.split()
    for rel in untracked:
        if rel.startswith("node_modules"):
            continue
        src, dst = ROOT / rel, tmp / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            shutil.copy2(src, dst)
        except OSError:
            pass

    # Commit the applied state as the copy's baseline. Without this the copy is
    # permanently "dirty", so restoring a plant still differs from the tree the
    # first time and every restore would look like damage.
    sh("git add -A", cwd=tmp)
    commit = subprocess.run(
        'git -c user.email=gate@local -c user.name=gate commit --no-verify -q -m baseline',
        shell=True, cwd=tmp, capture_output=True)
    if commit.returncode != 0:
        print("warning: could not baseline the copy; restore comparisons will be noisy")
    mods = ROOT / "node_modules"
    if mods.exists():
        link = tmp / "node_modules"
        try:
            os.symlink(mods, link, target_is_directory=True)
        except OSError:
            # Windows without the symlink privilege: junction via cmd.
            if subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(mods)],
                              capture_output=True).returncode != 0:
                print("warning: node_modules not linked; jest owners may fail")
    return tmp


def drop_worktree(tmp: Path) -> None:
    sh(f'git worktree remove --force "{tmp}"')
    shutil.rmtree(tmp, ignore_errors=True)


def main() -> int:
    global WORK
    args = sys.argv[1:]
    run_plants = "--plants" in args
    keep = "--keep" in args
    in_tree = "--in-tree" in args

    if not LEDGER.exists():
        print("no EXPECTATIONS.md — this repo is assessed by nothing but its "
              "test count. Write the ledger first.")
        return 2
    if in_tree and not tree_clean():
        print("tree is dirty and --in-tree mutates it; commit or stash first.")
        return 2
    if run_plants and not in_tree and not tree_clean():
        print("note: tree is dirty; plants run against HEAD in a throwaway "
              "worktree, so the working copy is not what gets tested.")

    tmp = None
    if run_plants and not in_tree:
        tmp = make_worktree()
        WORK = tmp
        print(f"plants run in throwaway worktree {tmp} (source tree untouched)")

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
            before = status(WORK)
            plant_rc = sh(exp["plant"])
            restore(WORK)
            after = status(WORK)
            if after != before:
                all_met = False
                fals_note = f"RESTORE LEFT THE TREE DIFFERENT ({exp['id']})"
                rows.append((exp, owned, satisfied, False, fals_note, False))
                continue
            falsifiable = plant_rc != 0
            fals_note = ("owner reddened on the planted violation"
                         if falsifiable else
                         "PLANT DID NOT REDDEN THE OWNER — expectation is "
                         "unowned in practice")

        met = owned and satisfied and falsifiable is not False
        if not met:
            all_met = False
        rows.append((exp, owned, satisfied, falsifiable, fals_note, met))

    if tmp is not None and not keep:
        drop_worktree(tmp)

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