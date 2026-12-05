#!/usr/bin/env python3
"""Simple authorized TCP port scanner.

Only scan systems you own or have permission to test.
"""
import argparse
import re
import socket
from concurrent.futures import ThreadPoolExecutor, as_completed

SERVICES = {
    21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS",
    80: "HTTP", 110: "POP3", 143: "IMAP", 443: "HTTPS",
    3306: "MySQL", 3389: "RDP", 5432: "PostgreSQL", 6379: "Redis",
    8080: "HTTP-Alt", 8443: "HTTPS-Alt",
}

# M-105: bounds the tool itself, not just its intent. A raw range of six
# figures and a raw worker count of four figures turn a scanner into a flood
# with extra steps; the clamps make the worst case a known one.
MAX_WORKERS = 256
MIN_WORKERS = 1
MIN_TIMEOUT = 0.1
MAX_TIMEOUT = 5.0
MAX_PORT = 65535


def _sanitize_banner(text):
    """M-107: a banner is remote bytes. Control characters and escape codes
    leave it before it reaches a terminal; the length is capped twice."""
    cleaned = re.sub(r"[\x00-\x1f\x7f-\x9f]", "", text)
    cleaned = "".join(ch for ch in cleaned if ch.isprintable())
    return cleaned[:120]


def grab_banner(sock):
    try:
        sock.settimeout(1.0)
        banner = sock.recv(1024).decode(errors="replace").strip()
        return _sanitize_banner(banner.splitlines()[0]) if banner else ""
    # M-106: only transport failures read as "no banner". A refactor bug
    # (AttributeError and friends) must not masquerade as a closed port.
    except (OSError, ValueError, IndexError):
        return ""


def scan_port(host, port, timeout):
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            banner = grab_banner(sock)
            return {"port": port, "state": "open",
                    "service": SERVICES.get(port, "unknown"),
                    "banner": banner}
    # M-106: create_connection and recv raise OSError (socket.timeout is an
    # OSError subclass); anything else is a bug in this file, not a port state.
    except OSError:
        return {"port": port, "state": "closed/filtered",
                "service": SERVICES.get(port, "unknown"),
                "banner": ""}


def main():
    ap = argparse.ArgumentParser(description="Authorized TCP port scanner")
    ap.add_argument("host")
    ap.add_argument("start", type=int, nargs="?", default=1)
    ap.add_argument("end", type=int, nargs="?", default=1024)
    ap.add_argument("--timeout", type=float, default=0.5)
    ap.add_argument("--workers", type=int, default=100)
    ap.add_argument("--open-only", action="store_true", help="Only print open ports")
    args = ap.parse_args()

    # M-105: host shape and range/worker bounds, refused before any packet.
    host = args.host.strip()
    if not host or len(host) > 253 or any(c.isspace() for c in host) \
            or "://" in host:
        ap.error("host must be a bare hostname or address (no scheme, no spaces)")
    if not (1 <= args.start <= args.end <= MAX_PORT):
        ap.error(f"port range must satisfy 1 <= start <= end <= {MAX_PORT}")
    workers = max(MIN_WORKERS, min(args.workers, MAX_WORKERS))
    timeout = max(MIN_TIMEOUT, min(args.timeout, MAX_TIMEOUT))

    print(f"Scanning {host} ports {args.start}-{args.end} "
          f"(timeout {timeout}s, {workers} workers)\n")

    results = []
    # M-105: submit in waves of the worker pool times four, so the whole range
    # is never queued at once and the pool's queue stays a known size.
    wave = workers * 4
    port_list = list(range(args.start, args.end + 1))
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for start_at in range(0, len(port_list), wave):
            chunk = port_list[start_at:start_at + wave]
            futures = {ex.submit(scan_port, host, p, timeout): p for p in chunk}
            for fut in as_completed(futures):
                results.append(fut.result())

    results.sort(key=lambda r: r["port"])
    for r in results:
        if args.open_only and r["state"] != "open":
            continue
        line = f"  {r['port']:5d}  {r['state']:16s} {r['service']}"
        if r["banner"]:
            line += f"  banner: {r['banner']}"
        print(line)

    open_count = sum(1 for r in results if r["state"] == "open")
    print(f"\n{open_count} open port(s) out of {len(results)} scanned")


if __name__ == "__main__":
    main()