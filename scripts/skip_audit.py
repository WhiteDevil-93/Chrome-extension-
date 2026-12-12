#!/usr/bin/env python3
"""Skip audit: every intentional skip must be on the manifest, with a reason.

A skip is a capability nobody exercises. Widepipe carries seven of them and the
Windows ACL tests vanish on Linux — both invisible until counted. This lists the
skips in the tree, diffs them against `tests/skips.manifest.json` and fails when
one is unlisted or listed-but-gone (a stale entry teaches nothing).

Usage: python scripts/skip_audit.py [--write]   (--write refreshes the manifest)
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "tests" / "skips.manifest.json"

# jest: test.skip( / it.skip( / describe.skip( / testIf(platform...) style is
# covered by the platform helper too; pytest: @pytest.mark.skip / skipif, and
# module-level pytest.skip(...) inside try/except ImportError.
JEST = re.compile(r"^\s*(?:test|it|describe)\.skip\(\s*['\"]([^'\"]+)")
PYTEST_MARK = re.compile(r"^\s*@pytest\.mark\.(skip|skipif)\b")
PYTEST_MODULE = re.compile(r"\bpytest\.(skip|importorskip)\(")


def scan() -> list[dict]:
    found: list[dict] = []
    paths = (list(ROOT.glob("tests/*.test.js")) + list(ROOT.glob("hub/tests/*.py"))
             + [p for p in ROOT.glob("widepipe/**/test_*.py") if ".venv" not in p.parts])
    for path in sorted(paths):
        rel = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        if path.suffix == ".js":
            for line in text.splitlines():
                m = JEST.match(line)
                if m:
                    found.append({"file": rel, "test": m.group(1)})
                if re.search(r"\?\s*test\s*:\s*test\.skip", line):
                    found.append({"file": rel, "test": "<platform helper>"})
        else:
            lines = text.splitlines()
            for i, line in enumerate(lines):
                if PYTEST_MARK.match(line):
                    name = "<unnamed>"
                    for nxt in lines[i + 1:i + 4]:
                        m = re.match(r"def (test_\w+)", nxt)
                        if m:
                            name = m.group(1)
                            break
                    found.append({"file": rel, "test": name})
            if PYTEST_MODULE.search(text) and "__future__" not in text[:80]:
                found.append({"file": rel, "test": "<module-level skip>"})
    return found


def main() -> int:
    found = scan()
    if "--write" in sys.argv:
        MANIFEST.parent.mkdir(parents=True, exist_ok=True)
        MANIFEST.write_text(json.dumps({"skips": found}, indent=1) + "\n", encoding="utf-8")
        print(f"wrote {len(found)} skip(s) to {MANIFEST.relative_to(ROOT)}")
        return 0

    if not MANIFEST.exists():
        print("no tests/skips.manifest.json — run with --write once and give each a reason")
        return 2
    listed = {(e["file"], e["test"]) for e in json.loads(MANIFEST.read_text(encoding="utf-8"))["skips"]}
    actual = {(e["file"], e["test"]) for e in found}

    unlisted = sorted(actual - listed)
    stale = sorted(listed - actual)

    for f, t in unlisted:
        print(f"UNLISTED SKIP {f} :: {t}")
    for f, t in stale:
        print(f"STALE ENTRY   {f} :: {t}")
    unreasoned = [e for e in json.loads(MANIFEST.read_text(encoding="utf-8"))["skips"] if not e.get("reason")]
    for e in unreasoned:
        print(f"NO REASON     {e['file']} :: {e['test']}")
    print(f"\n{len(actual)} skip(s) in the tree, {len(listed)} on the manifest")
    return 0 if not unlisted and not stale and not unreasoned else 1


if __name__ == "__main__":
    sys.exit(main())
