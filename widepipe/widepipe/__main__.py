"""CLI: run the harness, or the acquire scaffolding in dry-run mode."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from . import NOTICE, Session, acquire, run
from .batch import BatchLog, item_output, parse_batch, summarise
from .guardrails import GuardrailError, redact
from .seams import NoDeviceConfigured, NoExecutorConfigured, NoLicenceClientConfigured, PluginError
from .targets import auth_required_for, load_targets


def _read_cookie_file(path: str | None) -> str:
    """Read the cookie file with a context manager; raise OSError on a bad path.

    Callers turn that into the JSON error shape the native host's last-line
    parse expects -- a bare ``open()`` traceback is neither.
    """
    if not path:
        return ""
    with open(path, encoding="utf-8") as fh:
        return fh.read().strip()


def _parse_headers(items):
    """'Name: value' pairs; the '=' spelling is tolerated like widevine.py."""
    headers = {}
    for item in items or []:
        name, sep, value = item.partition(":")
        if not sep or "=" in name:
            name, sep, value = item.partition("=")
        if sep and name.strip() and value.strip():
            headers[name.strip()] = value.strip()
    return headers


def _pop_header(headers: dict, name: str) -> str:
    for key in list(headers):
        if key.lower() == name.lower():
            return str(headers.pop(key) or "")
    return ""


def _session_for(manifest_url: str, headers: dict, cfg: dict) -> Session:
    """Build a Session for one manifest URL, without mutating the shared headers."""
    local = dict(headers)
    parsed = urlsplit(manifest_url)
    cookie_header = _pop_header(local, "Cookie")
    auth_header = _pop_header(local, "Authorization")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    return Session(
        origin=origin,
        cookie_header=cookie_header,
        auth_header=auth_header,
        referer=_pop_header(local, "Referer"),
        # M-30: entitlement is asserted by presenting a session credential, not
        # by a bare true. An origin the targets file declares public
        # (auth_required = false) needs no credential, so it asserts none.
        entitled=bool(cookie_header or auth_header)
        or not auth_required_for(origin, cfg),
        extra=local,
    )


def _run_batch(args, headers: dict, cfg: dict, gate_path: str) -> int:
    """Sequential batch acquire: continue on failure, JSONL log, summary last."""
    session_cfg = cfg.get("session", {}) or {}
    service = args.batch_service_url or session_cfg.get("batch_service_url", "")
    try:
        text = Path(args.batch).read_text(encoding="utf-8")
    except OSError as error:
        print(json.dumps({"ok": False, "reason": f"batch file unreadable: {error}"}))
        return 1

    items, skipped = parse_batch(text.splitlines(), service)
    log_path = args.batch_log or f"widepipe-batch-{datetime.now():%Y%m%d-%H%M%S}.jsonl"
    acquired = failed = 0
    with BatchLog(log_path) as log:
        for index, item in enumerate(items, 1):
            output = item_output(args.output, index) if len(items) > 1 else args.output
            keys: list = []
            try:
                result = acquire(
                    manifest_url=item.url,
                    session=_session_for(item.url, headers, cfg),
                    targets=cfg, provider_override=args.provider,
                    client_override=args.licence_client,
                    dry_run=not args.no_dry_run,
                    output_path=output, input_path=args.input,
                    execute=args.execute, executor_override=args.executor,
                    challenge=args.challenge.encode(),
                    licence_url=args.licence_url, pssh_b64=args.pssh_base64,
                    gate_path=gate_path,
                )
                record = result.as_log()
                record.update({"index": index, "item": item.raw})
                ok = result.ok
                keys = result.keys
            except (NoDeviceConfigured, NoLicenceClientConfigured, NoExecutorConfigured,
                    PluginError, GuardrailError) as error:
                record = {"index": index, "item": item.raw, "ok": False,
                          "seam": type(error).__name__, "reason": redact(str(error))}
                ok = False
            except Exception as error:  # noqa: BLE001 - per-item failure must not stop the batch
                record = {"index": index, "item": item.raw, "ok": False,
                          "reason": redact(f"{type(error).__name__}: {error}")}
                ok = False

            log.write(record)  # the log never carries key hex
            line = dict(record)
            if args.emit_keys:
                line["keys"] = [
                    {"type": "CONTENT", "kid": kid, "key": key} for kid, key in keys]
                line["content_keys"] = [key for _, key in keys]
            print(json.dumps(line))
            acquired += 1 if ok else 0
            failed += 0 if ok else 1

    summary = summarise(len(items) + len(skipped), acquired, failed, len(skipped))
    summary["log"] = str(log_path)
    if skipped:
        summary["skippedItems"] = [
            {"item": raw, "reason": reason} for raw, reason in skipped]
    print(json.dumps(summary))
    return 0 if failed == 0 else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=NOTICE)
    sub = parser.add_subparsers(dest="command")

    run_parser = sub.add_parser("run", help="mock-path regression run")
    run_parser.add_argument("--origin", required=True, help="allowlisted origin you own")
    run_parser.add_argument("--cookie-file", help="file containing YOUR OWN session cookie header")
    run_parser.add_argument("--output", default="widepipe-output.bin")

    acq = sub.add_parser("acquire", help="scaffolding up to the plugin seams (dry-run by default)")
    acq.add_argument("manifest_url", nargs="?",
                     help="allowlisted manifest URL (omit with --batch)")
    acq.add_argument("--batch", metavar="FILE",
                     help="file of manifest URLs or file_id lines; runs sequentially")
    acq.add_argument("--batch-service-url", default=None,
                     help="prefix for file_id lines (e.g. https://host/vl.php?)")
    acq.add_argument("--batch-log", default=None,
                     help="append per-item JSONL here (default: widepipe-batch-<time>.jsonl)")
    acq.add_argument("--provider", default=None,
                     help="CdmProvider entry-point name / module:Class / 'none'")
    acq.add_argument("--licence-client", default=None,
                     help="LicenceClient entry-point name / module:Class / 'none'")
    acq.add_argument("--cookie-file", help="file containing YOUR OWN session cookie header")
    acq.add_argument("--header", action="append",
                     help="session header 'Name: value' (repeatable). Cookie / Authorization / "
                          "Referer feed the session; every other header travels with the requests")
    acq.add_argument("--targets", default=None, help="path to targets.toml")
    acq.add_argument("--output", default="widepipe-acquire.mp4")
    acq.add_argument("--input", default="<encrypted-input>",
                     help="encrypted media file the plan's mp4decrypt runs on")
    acq.add_argument("--execute", action="store_true",
                     help="run the constructed plan through an Executor; needs "
                          "WIDEPIPE_EXECUTE=1 and WIDEPIPE_ENABLE_LIVE_PATH=1")
    acq.add_argument("--executor", default=None,
                     help="Executor entry-point name / module:Class / 'none'")
    acq.add_argument("--no-dry-run", action="store_true",
                     help="perform the live licence exchange; the plan is still only "
                          "built unless --execute is also given")
    acq.add_argument("--challenge", default="synthetic-challenge")
    acq.add_argument("--licence-url", default="",
                     help="explicit licence URL (wins over the template and the manifest declaration; "
                          "still allowlist-checked)")
    acq.add_argument("--pssh-base64", default="",
                     help="the stream's PSSH (base64); a live plugin signs the challenge for this "
                          "PSSH instead of one synthesised from the KID")
    acq.add_argument("--gate", default=None,
                     help="entitlement probe path; empty skips the probe — the manifest fetch and "
                          "licence POST then carry the credential and are the gate (default: "
                          "[session].gate, else /entitlement)")
    acq.add_argument("--emit-keys", action="store_true",
                     help="machine output for the native host: the last stdout line carries "
                          "keys / content_keys (the as_log output never does)")

    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 2
    if args.command == "acquire":
        if args.batch and args.manifest_url:
            print(json.dumps({"ok": False, "reason": "use either a manifest URL or --batch, not both"}))
            return 2
        if not args.batch and not args.manifest_url:
            print(json.dumps({"ok": False, "reason": "a manifest URL or --batch is required"}))
            return 2

    if args.command == "run":
        try:
            cookie = _read_cookie_file(args.cookie_file)
        except OSError as e:
            # The native host parses the last stdout line as JSON; a traceback
            # here reads as an unparseable result, so report the failure in shape.
            print(json.dumps({"ok": False, "reason": f"cookie file unreadable: {e}"}))
            return 1
        result = run(session=Session(origin=args.origin, cookie_header=cookie,
                                     entitled=bool(cookie)), output_path=args.output)
        print(json.dumps(result.as_log(), indent=2))
        return 0 if result.ok else 1

    # A browser-driven call supplies the page's headers; a shell call supplies
    # a cookie file. The caller runs the command, so entitlement is asserted.
    try:
        cookie = _read_cookie_file(args.cookie_file)
    except OSError as e:
        print(json.dumps({"ok": False, "reason": f"cookie file unreadable: {e}"}))
        return 1
    headers = _parse_headers(args.header)
    if cookie:
        headers.setdefault("Cookie", cookie)
    cfg = load_targets(args.targets)
    session_cfg = cfg.get("session", {}) or {}
    for name, value in (session_cfg.get("headers") or {}).items():
        headers.setdefault(str(name), str(value))
    # An explicit --gate wins; otherwise the config decides, and /entitlement
    # stays the fixture default.
    gate_path = args.gate if args.gate is not None else session_cfg.get("gate", "/entitlement")
    if args.batch:
        return _run_batch(args, headers, cfg, gate_path)
    session = _session_for(args.manifest_url, headers, cfg)
    try:
        result = acquire(
            manifest_url=args.manifest_url,
            session=session,
            targets=cfg, provider_override=args.provider,
            client_override=args.licence_client, dry_run=not args.no_dry_run,
            output_path=args.output, input_path=args.input,
            execute=args.execute, executor_override=args.executor,
            challenge=args.challenge.encode(),
            licence_url=args.licence_url, pssh_b64=args.pssh_base64,
            gate_path=gate_path,
        )
    except (NoDeviceConfigured, NoLicenceClientConfigured, NoExecutorConfigured,
            PluginError, GuardrailError) as error:
        # One line, machine-readable: the hub and the native host both parse the
        # last stdout line, so an indented dump here would lose the seam's name.
        print(json.dumps({"ok": False, "seam": type(error).__name__,
                          "error": str(error)}))
        return 3
    if args.emit_keys:
        # One line, machine-readable, for the native host's last-line parse.
        # Every live key is a CONTENT key (the plugin asks for CONTENT only).
        payload = result.as_log()
        payload["keys"] = [
            {"type": "CONTENT", "kid": kid, "key": key} for kid, key in result.keys]
        payload["content_keys"] = [key for _, key in result.keys]
        print(json.dumps(payload))
        return 0 if (result.ok and result.keys) else 1
    print(json.dumps(result.as_log(), indent=2))
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
