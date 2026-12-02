"""Orchestration: validate → parse → (mock) licence → clear segments → mux.

Every stage fails closed. There is no credential-extraction stage and no
live-service decryption stage; see the package NOTICE.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from ._http import request, clear_log
from .classify import classify_http
from .guardrails import redact
from .licence import MockLicenceClient, LicenceError
from .manifest import parse_manifest
from .muxer import mux
from .session import Session, bootstrap_session, SessionError
from .targets import assert_allowed, TargetDenied, redirect_allower


@dataclass
class RunResult:
    ok: bool
    origin: str
    stages: list[str] = field(default_factory=list)
    output: str | None = None
    reason: str | None = None

    def as_log(self) -> dict:
        return {"ok": self.ok, "origin": redact(self.origin),
                "stages": self.stages, "output": self.output,
                "reason": redact(self.reason)}


def run(*, session: Session, manifest_path: str = "/manifest.mpd",
        output_path: str | Path, targets: dict | None = None,
        challenge: bytes = b"synthetic-challenge") -> RunResult:
    clear_log()
    result = RunResult(ok=False, origin=session.origin)
    try:
        validated = bootstrap_session(session, targets)
        result.stages.append("session-validated")

        manifest_url = f"{validated.origin}{manifest_path}"
        assert_allowed(manifest_url, targets)
        status, headers, body = request("GET", manifest_url, headers=validated.session.headers(),
                                         is_allowed=redirect_allower(targets))
        verdict = classify_http(status, headers.get("Content-Type", ""), body)
        if verdict.stop or status != 200:
            raise SessionError(f"manifest fetch refused: {verdict.kind} ({status})")
        manifest = parse_manifest(body.decode("utf-8", "replace"), validated.origin)
        if manifest.live:
            raise SessionError("live/dynamic manifest: refusing to record an unbounded stream")
        result.stages.append("manifest-parsed")

        for licence_url in manifest.resolved_licences():
            client = MockLicenceClient(validated, targets)
            client.request(licence_url, challenge)
            result.stages.append("mock-licence-accepted")
        if not manifest.resolved_licences():
            raise LicenceError("manifest declared no licence endpoint; refusing an unauthenticated path")

        chunks = []
        for media_url in manifest.resolved_media():
            assert_allowed(media_url, targets)
            status, headers, payload = request("GET", media_url, headers=validated.session.headers(),
                                                  is_allowed=redirect_allower(targets))
            verdict = classify_http(status, headers.get("Content-Type", ""), payload)
            if verdict.stop or status != 200:
                raise SessionError(f"media fetch refused: {verdict.kind} ({status})")
            if not payload:
                raise SessionError("empty media body: payload mismatch, not a successful download")
            chunks.append(payload)
        result.stages.append(f"segments-fetched:{len(chunks)}")

        out = mux(chunks, output_path)
        result.output = str(out)
        result.stages.append("muxed")
        result.ok = True
    except (SessionError, LicenceError, TargetDenied, ValueError, OSError) as error:
        result.reason = str(error)
    return result
