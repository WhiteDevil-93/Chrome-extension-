#!/usr/bin/env python3
"""Static fixture server for the milestone-A acquire matrix.

Serves two routes for the fixture target (default 127.0.0.1:14434):
  GET /entitlement -> 200 JSON {"status":"ok"} (the CLI's bootstrap gate)
  GET /manifest.mpd -> a minimal static DASH MPD whose <cenc:pssh> carries
      the same PSSH bytes the probe uses, and whose laurl points at the
      loopback licence fixture.

Zero egress: only loopback routes are served.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# The same PSSH bytes the fixture probe uses (KID 0011...); kept in a text
# file beside the probe so the MPD and the probe can never drift apart.
PSSH_B64_PATH = ".tmp-probe/pssh_b64.txt"

LICENCE_PORT = os.environ.get("WIDEPIPE_FIXTURE_LICENCE_PORT", "14431")


def _load_pssh_b64() -> str:
    with open(PSSH_B64_PATH, "rb") as handle:
        raw = handle.read().strip().decode()
    decoded = base64.b64decode(raw)
    # widepipe's dash parser consumes the content-only PSSH; strip the 8-byte
    # size/type header (which the probe formats as the full BMFF box).
    content = decoded[8:]
    return base64.b64encode(content).decode()


def manifest_text(pssh_b64: str) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:MPD:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static" mediaPresentationDuration="PT1S" minBufferTime="PT1S" maxSegmentDuration="PT1S">
  <Period id="p1" start="PT0S">
    <AdaptationSet contentType="video">
      <Representation id="rep" bandwidth="100000">
        <BaseURL>http://127.0.0.1:14434/media/init.mp4</BaseURL>
      </Representation>
      <ContentProtection schemeIdUri="urn:mpeg:cenc:2013" value="widevine" />
      <cenc:pssh xmlns:cenc="urn:mpeg:cenc:2013">{pssh_b64}</cenc:pssh>
      <SegmentTemplate timescale="1000000" initialization="init.mp4">
        <BaseURL>http://127.0.0.1:14434/media/</BaseURL>
      </SegmentTemplate>
      <cenc:pssh xmlns:cenc="urn:mpeg:cenc:2013">{pssh_b64}</cenc:pssh>
    </AdaptationSet>
  </Period>
  <BaseURL>http://127.0.0.1:14434/</BaseURL>
  <SegmentTemplate timescale="1000000" initialization="init.mp4">
    <BaseURL>http://127.0.0.1:14434/media/</BaseURL>
  </SegmentTemplate>
  <ServiceDescription>
    <BaseURL>http://127.0.0.1:{LICENCE_PORT}/no_auth</BaseURL>
    <laurl>http://127.0.0.1:{LICENCE_PORT}/no_auth</laurl>
  </ServiceDescription>
</MPD>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "statict-fixture/1.0"

    def log_message(self, *_args):
        pass

    def _write(self, status: int, body: bytes, ctype: str):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0].rstrip("/")
        if path == "/entitlement":
            body = json.dumps({"status": "ok"}).encode()
            self._write(200, body, "application/json")
            return
        if path == "/manifest.mpd":
            body = manifest_text(_load_pssh_b64()).encode("utf-8")
            self._write(200, body, "application/dash+xml")
            return
        self._write(404, b"not found\n", "text/plain")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=14434)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"static fixture listening on http://{args.host}:{args.port}", flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
