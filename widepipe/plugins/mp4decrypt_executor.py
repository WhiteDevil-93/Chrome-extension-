"""Operator-supplied executor for the core's mux plan.

Personal/offline authorized testing only; no redistribution of decrypted
output. Operator warrants entitlement for configured targets. Core constructs
the mp4decrypt/ffmpeg command lines; this plugin runs them.

Env contract:
  WIDEPIPE_ENABLE_LIVE_PATH=1   the live-path opt-in core already uses.
  WIDEPIPE_EXECUTE=1            the separate execution opt-in.
  WIDEPIPE_MP4DECRYPT           optional absolute path to mp4decrypt.
  WIDEPIPE_FFMPEG               optional absolute path to ffmpeg.

Key hex is masked in every step string and stderr tail. The plan's workdir is
removed on success and on failure, unless the output itself lives inside it.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

from widepipe.guardrails import require_opt_in
from widepipe.seams import AcquireContext, ExecutionResult

ENV_OPT_IN = "WIDEPIPE_ENABLE_LIVE_PATH"
ENV_EXECUTE = "WIDEPIPE_EXECUTE"
ENV_MP4DECRYPT = "WIDEPIPE_MP4DECRYPT"
ENV_FFMPEG = "WIDEPIPE_FFMPEG"

__all__ = ["Mp4decryptExecutor", "EXECUTOR"]


def _mask(text: str, keys: list) -> str:
    """Scrub every content-key spelling that reached a command or a log line."""
    cleaned = str(text)
    for _kid, key in keys or []:
        if key:
            cleaned = cleaned.replace(key, "[REDACTED]")
            cleaned = cleaned.replace(key.upper(), "[REDACTED]")
    return cleaned


def _resolve_tool(argv: list[str], env_name: str) -> list[str]:
    """Use the operator's absolute tool path, else PATH; leave the rest alone."""
    resolved = list(argv)
    if not resolved:
        return resolved
    tool = resolved[0]
    if os.sep in tool or (os.altsep and os.altsep in tool):
        return resolved
    override = os.environ.get(env_name)
    if override:
        resolved[0] = override
    elif shutil.which(tool):
        resolved[0] = shutil.which(tool)
    return resolved


def _output_path(plan, ctx: AcquireContext) -> str:
    meta = (ctx.metadata or {}) if ctx is not None else {}
    explicit = meta.get("output_path")
    if explicit:
        return str(explicit)
    mux = list(getattr(plan, "mux_argv", []) or [])
    return str(mux[-1]) if mux else ""


class Mp4decryptExecutor:
    """Runs the plan's decrypt then mux commands, fail closed."""

    name = "mp4decrypt"

    def execute(self, plan, keys: list, ctx: AcquireContext) -> ExecutionResult:
        require_opt_in("mux execution", ENV_EXECUTE)
        require_opt_in("mux execution", ENV_OPT_IN)

        output = _output_path(plan, ctx)
        workdir = Path(plan.workdir) if getattr(plan, "workdir", None) else None
        steps: list[str] = []
        try:
            for label, argv, env_name in (
                ("mp4decrypt", list(getattr(plan, "decrypt_argv", []) or []), ENV_MP4DECRYPT),
                ("ffmpeg", list(getattr(plan, "mux_argv", []) or []), ENV_FFMPEG),
            ):
                if not argv:
                    return ExecutionResult(
                        ok=False, output=output, steps=tuple(steps),
                        reason=f"plan has no {label} command",
                    )
                argv = _resolve_tool(argv, env_name)
                steps.append(f"{label}: " + " ".join(_mask(arg, keys) for arg in argv))
                result = subprocess.run(
                    argv, capture_output=True, text=True, shell=False,
                )
                tail = _mask((result.stderr or result.stdout or "").strip()[-400:], keys)
                steps.append(
                    f"{label}: exit={result.returncode}" + (f" :: {tail}" if tail else "")
                )
                if result.returncode != 0:
                    return ExecutionResult(
                        ok=False, output=output, steps=tuple(steps),
                        reason=f"{label} exited {result.returncode}",
                    )
            if output and not Path(output).is_file():
                return ExecutionResult(
                    ok=False, output=output, steps=tuple(steps),
                    reason="mux exited 0 but wrote no output file",
                )
            return ExecutionResult(ok=True, output=output, steps=tuple(steps))
        finally:
            if workdir and workdir.is_dir():
                out = Path(output).resolve() if output else None
                # The output may deliberately live inside the workdir; keep it.
                if not (out and out.is_relative_to(workdir.resolve())):
                    shutil.rmtree(workdir, ignore_errors=True)


EXECUTOR = Mp4decryptExecutor()
