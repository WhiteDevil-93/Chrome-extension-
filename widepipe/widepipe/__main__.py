"""CLI: run the harness, or the acquire scaffolding in dry-run mode."""

from __future__ import annotations

import argparse
import json
import sys

from . import NOTICE, Session, run, acquire
from .seams import NoDeviceConfigured, NoLicenceClientConfigured, PluginError
from .targets import load_targets


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=NOTICE)
    sub = parser.add_subparsers(dest="command")

    run_parser = sub.add_parser("run", help="mock-path regression run")
    run_parser.add_argument("--origin", required=True, help="allowlisted origin you own")
    run_parser.add_argument("--cookie-file", help="file containing YOUR OWN session cookie header")
    run_parser.add_argument("--output", default="widepipe-output.bin")

    acq = sub.add_parser("acquire", help="scaffolding up to the plugin seams (dry-run by default)")
    acq.add_argument("manifest_url", help="allowlisted manifest URL")
    acq.add_argument("--provider", default=None,
                     help="CdmProvider entry-point name / module:Class / 'none'")
    acq.add_argument("--licence-client", default=None,
                     help="LicenceClient entry-point name / module:Class / 'none'")
    acq.add_argument("--cookie-file", help="file containing YOUR OWN session cookie header")
    acq.add_argument("--targets", default=None, help="path to targets.toml")
    acq.add_argument("--output", default="widepipe-acquire.mp4")
    acq.add_argument("--no-dry-run", action="store_true",
                     help="not implemented in core; refused by the guardrail")
    acq.add_argument("--challenge", default="synthetic-challenge")

    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 2

    if args.command == "run":
        cookie = open(args.cookie_file, encoding="utf-8").read().strip() if args.cookie_file else ""
        result = run(session=Session(origin=args.origin, cookie_header=cookie,
                                     entitled=bool(cookie)), output_path=args.output)
        print(json.dumps(result.as_log(), indent=2))
        return 0 if result.ok else 1

    cookie = open(args.cookie_file, encoding="utf-8").read().strip() if args.cookie_file else ""
    cfg = load_targets(args.targets)
    try:
        result = acquire(
            manifest_url=args.manifest_url,
            session=Session(origin=args.manifest_url.split("/manifest")[0],
                            cookie_header=cookie, entitled=bool(cookie)),
            targets=cfg, provider_override=args.provider,
            client_override=args.licence_client, dry_run=not args.no_dry_run,
            output_path=args.output, challenge=args.challenge.encode(),
        )
    except (NoDeviceConfigured, NoLicenceClientConfigured, PluginError) as error:
        print(json.dumps({"ok": False, "seam": type(error).__name__,
                          "error": str(error)}, indent=2))
        return 3
    print(json.dumps(result.as_log(), indent=2))
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
