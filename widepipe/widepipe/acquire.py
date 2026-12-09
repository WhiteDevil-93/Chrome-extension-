"""The acquire pipeline — scaffolding up to and around the two plugin seams.

    manifest → PSSH/KIDs → CdmProvider.provide() → LicenceClient.acquire()
    → key handoff → decrypt/mux plan → TemporaryDirectory cleanup

Core stops at NoDeviceConfigured when no provider is registered. There is no
device bootstrap, no challenge signing, and no key unwrapping in this package.
Mock path is the default; --provider stub never leaves loopback.
"""

from __future__ import annotations

import shutil
from dataclasses import dataclass, field
from pathlib import Path
from uuid import UUID

from ._http import clear_log, request
from .classify import classify_http
from .decrypt import DecryptError, MuxPlan, build_plan
from .guardrails import redact, require_opt_in
from .manifest import parse_manifest
from .plugins import resolve
from .pssh import extract_kids
from .seams import (
    AcquireContext,
    Device,
    NoDeviceConfigured,
    NoExecutorConfigured,
    NoLicenceClientConfigured,
    PluginError,
    SignedMessage,
)
from .session import Session, bootstrap_session
from .targets import assert_allowed, load_targets, redirect_allower
from .urls import UrlError, fetch_service_certificate, render_licence_url


class AcquireError(RuntimeError):
    pass


@dataclass
class AcquireResult:
    ok: bool
    dry_run: bool
    stages: list[str] = field(default_factory=list)
    kids: list[str] = field(default_factory=list)
    key_count: int = 0
    plan: dict | None = None
    reason: str | None = None
    device_label: str = ""
    signed_labels: list[str] = field(default_factory=list)
    executed: bool = False
    output: str = ""
    execution: dict | None = None
    # (KID hex, key hex) pairs the licence client returned. `as_log()`
    # deliberately leaves this out (the log is safe to paste); machine
    # consumers (the native host) read the field directly.
    keys: list[tuple[str, str]] = field(default_factory=list)

    def as_log(self) -> dict:
        """Safe to paste into an issue: no key hex, no session credential."""
        return {
            "ok": self.ok, "dryRun": self.dry_run, "stages": self.stages,
            "kids": self.kids, "keyCount": self.key_count,
            "device": redact(self.device_label),
            "signedLabels": [redact(x) for x in self.signed_labels],
            "executed": self.executed, "output": redact(self.output),
            "execution": self.execution,
            "plan": self.plan, "reason": redact(self.reason),
        }


def acquire(*, manifest_url: str, session: Session, targets: dict | None = None,
            provider_override: str | None = None,
            client_override: str | None = None,
            dry_run: bool = True, output_path: str | Path = "widepipe-acquire.mp4",
            input_path: str = "<encrypted-input>",
            execute: bool = False,
            executor_override: str | None = None,
            challenge: bytes = b"synthetic-challenge",
            init_bytes: bytes = b"",
            licence_url: str = "",
            pssh_b64: str = "",
            gate_path: str = "/entitlement") -> AcquireResult:
    """Run the scaffolding. Everything crossing the plugin line is operator-supplied.

    ``licence_url`` — the caller's own licence URL (what the player actually
    called). Wins over the targets.toml template and the manifest declaration;
    it still has to pass the allowlist.
    ``pssh_b64`` — the caller's PSSH (base64, box or bare data). Travelled to
    the plugin in ``ctx.metadata``; a plugin that honours it signs a challenge
    for the stream's real PSSH instead of one synthesised from the KID alone.
    ``gate_path`` — entitlement probe path; empty skips the probe (the
    caller's own requests are the gate).
    ``input_path`` — the encrypted media the plan's mp4decrypt runs on.
    ``execute`` — run the constructed plan through an Executor. Off by default:
    core constructs commands, it does not execute them.
    """
    if execute:
        # Both gates are explicit and never inferred: the live path is one
        # operator decision, running subprocesses is another.
        require_opt_in("mux execution", "WIDEPIPE_EXECUTE")
        require_opt_in("mux execution", "WIDEPIPE_ENABLE_LIVE_PATH")
    cfg = targets if targets is not None else load_targets()
    result = AcquireResult(ok=False, dry_run=dry_run)
    clear_log()
    try:
        assert_allowed(manifest_url, cfg)
        result.stages.append("target-allowlisted")

        validated = bootstrap_session(session, cfg, gate_path=gate_path)
        result.stages.append("session-validated")

        status, headers, body = request("GET", manifest_url,
                                        headers=validated.session.headers(),
                                        is_allowed=redirect_allower(cfg))
        verdict = classify_http(status, headers.get("Content-Type", ""), body)
        if verdict.stop or status != 200 or not body:
            raise AcquireError(f"manifest refused: {verdict.kind} ({status})")
        manifest = parse_manifest(body.decode("utf-8", "replace"), manifest_url)
        if manifest.live:
            raise AcquireError("dynamic/live manifest: refusing an unbounded stream")
        result.stages.append("manifest-parsed")

        kids: list[UUID] = extract_kids(body.decode("utf-8", "replace"),
                                        init_bytes, manifest.kind)
        result.kids = [str(k) for k in kids]
        result.stages.append(f"kids-extracted:{len(kids)}")
        if not kids:
            raise AcquireError("no KIDs in manifest or init segment; nothing to hand to a plugin")

        # ---- seam 1: device -------------------------------------------------
        provider = resolve("provider", cfg, provider_override)
        device: Device = provider.provide()
        if device is None:
            raise AcquireError("CdmProvider.provide() returned None")
        result.device_label = device.label or type(device).__name__
        result.stages.append("device-provided")

        # ---- seam 2: licence ------------------------------------------------
        client = resolve("licence_client", cfg, client_override)
        template = (cfg.get("licence", {}) or {}).get("url_template", "")
        cert_url = (cfg.get("licence", {}) or {}).get("service_certificate_url", "")
        certificate = None
        if cert_url:
            certificate = fetch_service_certificate(cert_url, cfg,
                                                    validated.session.headers())
            result.stages.append("service-certificate-fetched")

        explicit = bool(licence_url)
        if explicit:
            assert_allowed(licence_url, cfg)
        keys: list[tuple[str, str]] = []
        ctx: AcquireContext | None = None
        for kid in kids:
            if explicit:
                resolved_url = licence_url
            elif template:
                resolved_url = render_licence_url(template, kid=kid,
                                                  manifest_url=manifest_url, targets=cfg)
            else:
                declared = manifest.resolved_licences()
                if not declared:
                    raise UrlError("manifest declares no licence URL and targets.toml has no template")
                resolved_url = declared[0]
                assert_allowed(resolved_url, cfg)
            metadata = {"kind": manifest.kind, "provider": result.device_label,
                        "output_path": str(output_path)}
            if pssh_b64:
                metadata["pssh_b64"] = pssh_b64
            ctx = AcquireContext(
                manifest_url=manifest_url, licence_url=resolved_url, kid=kid,
                session_headers=validated.session.headers(),
                service_certificate=certificate, dry_run=dry_run, targets=cfg,
                metadata=metadata,
            )
            signed: SignedMessage = client.acquire(challenge, kid, ctx)
            if signed is None:
                raise AcquireError("LicenceClient.acquire() returned None")
            keys.extend(list(signed.keys))
            result.signed_labels.append(signed.label or "signed-message")
            assert_allowed(resolved_url, cfg)
        result.stages.append("licence-acquired")
        result.key_count = len(keys)
        result.keys = list(keys)

        # ---- downstream: key handoff + mux plan -----------------------------
        if execute and not keys:
            raise AcquireError(
                "execute needs content keys; a dry run produces none "
                "(use --no-dry-run)"
            )
        if execute and input_path in ("", "<encrypted-input>"):
            raise AcquireError(
                "--execute needs --input <encrypted file>: the plan has no media "
                "to decrypt, and core does not fetch segments."
            )
        plan: MuxPlan = build_plan(keys, input_path, str(output_path))
        result.plan = plan.describe()
        result.stages.append("mux-plan-built")
        if not execute:
            # Nothing will run this plan: the per-call workdir is empty and
            # would leak one directory per plan-only acquire — a batch run
            # leaks one per item. describe() already captured the path.
            shutil.rmtree(plan.workdir, ignore_errors=True)
        if execute:
            try:
                executor = resolve("executor", cfg, executor_override)
            except Exception:
                # The seam missed before any executor took ownership of the
                # workdir; remove it rather than leak it behind the seam error.
                shutil.rmtree(plan.workdir, ignore_errors=True)
                raise
            execution = executor.execute(plan, keys, ctx)
            if execution is None:
                raise AcquireError("Executor.execute() returned None")
            result.executed = bool(execution.ok)
            result.output = execution.output or ""
            result.execution = {
                "ok": bool(execution.ok),
                "steps": list(execution.steps),
                "output": redact(execution.output),
                "reason": redact(execution.reason),
            }
            if not execution.ok:
                raise AcquireError(execution.reason or "executor reported failure")
            result.stages.append("mux-executed")
        result.ok = True
    except (AcquireError, UrlError, DecryptError, ValueError, OSError) as error:
        # M-64: the reason field is pasted into issues and logs; redact it like
        # every other surface here.
        result.reason = redact(str(error))
    except (NoDeviceConfigured, NoLicenceClientConfigured, NoExecutorConfigured, PluginError):
        # Seam failures are PROPAGATED, not folded into a result. "Nothing
        # registered" is a configuration fact the CLI must surface as a
        # distinct error, not a download that quietly failed.
        raise
    except Exception as error:
        # M-104: fold only ordinary failures. A MemoryError or RecursionError
        # is the machine talking, not the job failing; a reason field that says
        # "MemoryError" is a misdiagnosis with a redacted stamp on it.
        if isinstance(error, (MemoryError, RecursionError, SystemError)):
            raise
        result.reason = redact(f"{type(error).__name__}: {error}")
    return result
