#!/usr/bin/env python3
"""Simple authorized TCP port scanner.

Only scan systems you own or have permission to test.
"""
import argparse
import socket
from concurrent.futures import ThreadPoolExecutor, as_completed

SERVICES = {
    21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS",
    80: "HTTP", 110: "POP3", 143: "IMAP", 443: "HTTPS",
    3306: "MySQL", 3389: "RDP", 5432: "PostgreSQL", 6379: "Redis",
    8080: "HTTP-Alt", 8443: "HTTPS-Alt",
}

def grab_banner(sock):
    try:
        sock.settimeout(1.0)
        banner = sock.recv(1024).decode(errors="replace").strip()
        return banner.splitlines()[0][:120] if banner else ""
    except Exception:
        return ""

def scan_port(host, port, timeout):
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            banner = grab_banner(sock)
            return {"port": port, "state": "open",
                    "service": SERVICES.get(port, "unknown"),
                    "banner": banner}
    except Exception:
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

    print(f"Scanning {args.host} ports {args.start}-{args.end} "
          f"(timeout {args.timeout}s, {args.workers} workers)\n")

    results = []
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futures = {ex.submit(scan_port, args.host, p, args.timeout): p
                   for p in range(args.start, args.end + 1)}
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
