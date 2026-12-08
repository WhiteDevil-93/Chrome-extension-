"""Pre-push sanitisation gate.

The repository has one remote and it is public. This gate decides, before a
push leaves the machine, whether any outgoing path is private content or any
outgoing text carries session material. The policy lives in
`scripts/prepush_policy.toml`; this module only applies it.

Usage
  python scripts/prepush_sanitize.py --audit        # classify tracked files
  python scripts/prepush_sanitize.py --hook         # read git's pre-push stdin
  python scripts/prepush_sanitize.py --check PATH   # scan one working-tree file

The hook is installed with `git config core.hooksPath .githooks` (see
scripts/install-hooks.ps1). It fails closed: a violation exits non-zero and
git refuses the push.
"""

from __future__ import annotations

import argparse
import fnmatch
import re
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
POLICY_PATH = Path(__file__).with_name("prepush_policy.toml")


def git(*args: str, stdin: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=ROOT,
        input=stdin,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def load_policy() -> dict:
    with open(POLICY_PATH, "rb") as handle:
        return tomllib.load(handle)


def _matches(path: str, globs: list[str]) -> str | None:
    """Return the first matching glob, or None."""
    for pattern in globs:
        if fnmatch.fnmatch(path, pattern) or fnmatch.fnmatch(path, pattern.rstrip("/") + "/*"):
            return pattern
    return None


def classify(path: str, policy: dict) -> tuple[str, str]:
    """('public' | 'private', reason). Explicit decisions win; private globs next."""
    decisions = policy.get("decisions", {}) or {}
    if path in decisions:
        entry = decisions[path]
        verdict = str(entry.get("visibility", "public")).lower()
        return verdict, str(entry.get("reason", "explicit decision"))
    private = policy.get("private", {}) or {}
    hit = _matches(path, list(private.get("globs", [])))
    if hit:
        return "private", f"matches private glob {hit!r}"
    return "public", "default: source, test, or doc content"


def public_blob(path: str, policy: dict) -> bool:
    blobs = policy.get("blobs", {}) or {}
    return path in list(blobs.get("public", []))


def scan_text(text: str, policy: dict) -> list[tuple[int, str, str]]:
    hits: list[tuple[int, str, str]] = []
    compiled = [
        (rule.get("name", "secret"), re.compile(rule["pattern"], re.MULTILINE))
        for rule in policy.get("secret", []) or []
    ]
    for number, line in enumerate(text.splitlines(), 1):
        for name, pattern in compiled:
            if pattern.search(line):
                # Keep the message short; the line itself can be long.
                hits.append((number, name, line.strip()[:160]))
    return hits


def blob_text(sha: str, path: str) -> str | None:
    result = git("show", f"{sha}:{path}")
    if result.returncode != 0:
        return None
    return result.stdout


def is_binary_blob(sha: str, path: str) -> bool:
    result = subprocess.run(
        ["git", "show", f"{sha}:{path}"],
        cwd=ROOT,
        capture_output=True,
    )
    sample = result.stdout[:1024]
    return b"\x00" in sample or path.lower().endswith((".wvd", ".wvb"))


def check_path_at(sha: str, path: str, policy: dict) -> list[str]:
    problems: list[str] = []
    verdict, reason = classify(path, policy)
    if verdict == "private":
        problems.append(f"{path}: private content ({reason})")
        return problems
    binary = is_binary_blob(sha, path)
    if binary and path.lower().endswith((".wvd", ".wvb")) and not public_blob(path, policy):
        problems.append(
            f"{path}: device blob is not on the public allowlist "
            "(see [blobs].public in scripts/prepush_policy.toml)"
        )
        return problems
    if binary:
        # Packaged archives and images carry no line-addressable text; the
        # path decision above is the whole check.
        return problems
    text = blob_text(sha, path)
    if text is None:
        return problems
    for number, name, line in scan_text(text, policy):
        problems.append(f"{path}:{number}: {name} -> {line}")
    return problems


def check_worktree_path(path: str, policy: dict) -> list[str]:
    verdict, reason = classify(path, policy)
    if verdict == "private":
        return [f"{path}: private content ({reason})"]
    full = ROOT / path
    if not full.is_file():
        return [f"{path}: file not found"]
    raw = full.read_bytes()
    binary = b"\x00" in raw[:1024]
    if binary and path.lower().endswith((".wvd", ".wvb")):
        if not public_blob(path, policy):
            return [f"{path}: device blob is not on the public allowlist"]
        return []
    if binary:
        return []
    text = raw.decode("utf-8", "replace")
    return [
        f"{path}:{number}: {name} -> {line}"
        for number, name, line in scan_text(text, policy)
    ]


def tracked_paths() -> list[str]:
    result = git("ls-files")
    return [line for line in result.stdout.splitlines() if line]


def outgoing_paths(local_sha: str, remote_sha: str) -> list[str]:
    """Paths touched by commits the remote does not already have."""
    commits: list[str] = []
    if set(remote_sha) == {"0"}:
        result = git("rev-list", local_sha, "--not", "--remotes")
        commits = [line for line in result.stdout.splitlines() if line]
    else:
        result = git("rev-list", f"{remote_sha}..{local_sha}")
        commits = [line for line in result.stdout.splitlines() if line]

    if not commits:
        # Nothing new reachable from the remote; fall back to the tip diff.
        result = git("diff", "--name-only", "--diff-filter=ACMR", remote_sha, local_sha)
        return [line for line in result.stdout.splitlines() if line]

    seen: set[str] = set()
    for commit in commits:
        result = git("diff-tree", "--no-commit-id", "--name-only", "-r",
                     "--diff-filter=ACMR", commit)
        for line in result.stdout.splitlines():
            if line:
                seen.add(line)
    return sorted(seen)


def report(problems: list[str]) -> int:
    if not problems:
        print("prepush-sanitize: clean")
        return 0
    print(f"prepush-sanitize: {len(problems)} violation(s)", file=sys.stderr)
    for problem in problems:
        print(f"  {problem}", file=sys.stderr)
    print(
        "Blocked: git push refused. Fix the path/secret, or record an explicit "
        "decision in scripts/prepush_policy.toml.",
        file=sys.stderr,
    )
    return 1


def audit(policy: dict) -> int:
    rows = []
    for path in tracked_paths():
        verdict, reason = classify(path, policy)
        if verdict == "private" or path in (policy.get("decisions", {}) or {}):
            rows.append((verdict.upper(), path, reason))
    if not rows:
        print("prepush-sanitize audit: no private or explicitly-decided paths are tracked")
        return 0
    width = max(len(row[1]) for row in rows)
    for verdict, path, reason in rows:
        print(f"{verdict:8} {path:<{width}}  {reason}")
    return 0


def hook(policy: dict) -> int:
    problems: list[str] = []
    # 1. Never let a private path be tracked at all, regardless of the range.
    for path in tracked_paths():
        verdict, reason = classify(path, policy)
        if verdict == "private":
            problems.append(f"{path}: private content is tracked ({reason})")

    # 2. Scan every path the outgoing commits touch, at the pushed tip.
    lines = [line for line in sys.stdin.read().splitlines() if line.strip()]
    for line in lines:
        parts = line.split()
        if len(parts) != 4:
            continue
        _local_ref, local_sha, _remote_ref, remote_sha = parts
        for path in outgoing_paths(local_sha, remote_sha):
            problems.extend(check_path_at(local_sha, path, policy))
    return report(problems)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pre-push repo sanitisation gate")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--audit", action="store_true", help="classify tracked sensitive paths")
    group.add_argument("--hook", action="store_true", help="read git pre-push stdin and scan")
    group.add_argument("--check", metavar="PATH", help="scan one working-tree path")
    args = parser.parse_args(argv)

    policy = load_policy()
    if args.audit:
        return audit(policy)
    if args.check:
        return report(check_worktree_path(args.check, policy))
    return hook(policy)


if __name__ == "__main__":
    sys.exit(main())
