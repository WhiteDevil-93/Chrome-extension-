"""mp4decrypt / ffmpeg subprocess wrapper.

Scaffolding only: the command lines are built and validated, but no real key
material or encrypted media ships with core. In dry-run (the default) nothing
is executed. All intermediate files live in a TemporaryDirectory that is
removed even on failure.

Never log a content key. `describe_command` masks `--key` values and any hex
blob that looks like a key.
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from .guardrails import redact


class DecryptError(RuntimeError):
    pass


@dataclass(frozen=True)
class MuxPlan:
    dry_run: bool
    key_count: int
    decrypt_argv: list[str]
    mux_argv: list[str]
    workdir: str | None = None
    notes: list[str] = field(default_factory=list)

    def describe(self) -> dict:
        return {
            "dryRun": self.dry_run,
            "keyCount": self.key_count,
            "decrypt": _mask_keys(self.decrypt_argv),
            "mux": _mask_keys(self.mux_argv),
            "workdir": self.workdir,
            "notes": self.notes,
        }


def _mask_keys(argv: list[str]) -> list[str]:
    out = []
    mask_next = False
    for item in argv:
        if mask_next:
            out.append("--key [REDACTED]")
            mask_next = False
        elif item == "--key":
            mask_next = True
        else:
            out.append(redact(item))
    return out


def build_plan(keys: list[tuple[str, str]], encrypted: str, output: str,
               *, workdir: str | None = None) -> MuxPlan:
    for kid, key in keys:
        if not kid or not key:
            raise DecryptError("empty KID or key handed to the mux wrapper")
        # Synthetic fixtures use 32-hex keys; real plugin keys are opaque here.
        if any(c not in "0123456789abcdefABCDEF" for c in key):
            raise DecryptError("key is not hex; refusing to build a command line")
        # M-26: the KID goes onto mp4decrypt's command line next to the key. A
        # malformed one fails obscurely inside the tool; a leading dash would be
        # read as a flag. Bound it here, where the failure can name itself.
        kid_hex = kid.replace("-", "")
        if len(kid_hex) != 32 or any(c not in "0123456789abcdefABCDEF" for c in kid_hex):
            raise DecryptError("KID is not 16-byte hex; refusing to build a command line")
    decrypt_argv = ["mp4decrypt"]
    for kid, key in keys:
        decrypt_argv += ["--key", f"{kid.replace('-', '')}:{key}"]
    decrypt_argv += ["--show-progress", encrypted, str(Path(workdir or tempfile.gettempdir()) / "clear.mp4")]
    mux_argv = ["ffmpeg", "-y", "-i", str(Path(workdir or tempfile.gettempdir()) / "clear.mp4"),
                "-c", "copy", output]
    return MuxPlan(dry_run=True, key_count=len(keys), decrypt_argv=decrypt_argv,
                   mux_argv=mux_argv, workdir=workdir,
                   notes=["keys are never logged", "intermediates live in a TemporaryDirectory"])


def decrypt_and_mux(keys: list[tuple[str, str]], encrypted: str, output: str,
                    *, dry_run: bool = True, runner=None,
                    temp_parent: str | None = None) -> MuxPlan:
    """Build and optionally execute the decrypt → mux chain.

    dry_run=True (default) only builds the plan. Real execution requires an
    explicit opt-in from the caller and both binaries on PATH.
    """
    with tempfile.TemporaryDirectory(prefix="widepipe-", dir=temp_parent) as work:
        plan = build_plan(keys, encrypted, output, workdir=work)
        plan = MuxPlan(dry_run=dry_run, key_count=plan.key_count,
                       decrypt_argv=plan.decrypt_argv, mux_argv=plan.mux_argv,
                       workdir=work, notes=plan.notes)
        if dry_run:
            return plan
        for binary in ("mp4decrypt", "ffmpeg"):
            if shutil.which(binary) is None:
                raise DecryptError(f"{binary} not found on PATH; refusing a partial run")
        run = runner or subprocess.run
        for argv in (plan.decrypt_argv, plan.mux_argv):
            completed = run(argv, check=False, capture_output=True)
            code = getattr(completed, "returncode", 0)
            if code != 0:
                raise DecryptError(f"{Path(argv[0]).name} exited with {code}")
        return plan
