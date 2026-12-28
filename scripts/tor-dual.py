#!/usr/bin/env python3
"""Retry unresolved onion services over the alternate HTTP/HTTPS scheme.

The first map used HTTPS for v3 and HTTP for v2. Some onion services expose
only one scheme, so a single-scheme DOWN is not a valid negative. This pass
keeps the better observed response and records both attempts.

Usage: TOR_SOCKS_PORT=9056 C:/Python314/python.exe scripts/tor-dual.py
"""
import concurrent.futures as cf
import json
import os
import re
import sys
import time
from pathlib import Path

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
BASE = Path(__file__).resolve().parent.parent
OUT = BASE / "redteam" / "scratch" / "tor-map"
PORT = os.environ.get("TOR_SOCKS_PORT", "9055")
PX = {"http": f"socks5h://127.0.0.1:{PORT}", "https": f"socks5h://127.0.0.1:{PORT}"}
HDRS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; rv:135.0) Gecko/20100101 Firefox/135.0"}


def get(url, timeout=15):
    t0 = time.time()
    try:
        r = requests.get(url, headers=HDRS, proxies=PX, timeout=timeout,
                         verify=False, allow_redirects=True)
        title = ""
        m = re.search(r"<title[^>]*>(.*?)</title>", r.text[:6000], re.S | re.I)
        if m:
            title = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", m.group(1))).strip()[:100]
        return {"status": r.status_code, "bytes": len(r.text), "title": title,
                "final_url": r.url, "ms": int((time.time() - t0) * 1000), "error": None}
    except Exception as e:
        return {"status": 0, "bytes": 0, "title": "", "final_url": url,
                "ms": int((time.time() - t0) * 1000), "error": repr(e)[:140]}


def rank(status):
    if status == 0:
        return 0
    if status < 400:
        return 4
    if status < 500:
        return 3
    return 2


def main():
    src = OUT / "onions.jsonl"
    rows = [json.loads(x) for x in src.read_text(encoding="utf-8").splitlines() if x.strip()]
    new_only = "--new-only" in sys.argv
    selected = [r for r in rows if (r["status"] == 0 or r["status"] >= 400)
                and (not new_only or "attempts" not in r)]
    print(f"dual-scheme retry: {len(selected)} unresolved/non-200 rows, port {PORT}"
          + (" (new rows only)" if new_only else ""))
    results = []
    with cf.ThreadPoolExecutor(max_workers=16) as ex:
        futs = {}
        for r in selected:
            label = r["onion"].split(".")[0]
            current = "https" if len(label) == 56 else "http"
            alternate = "http" if current == "https" else "https"
            futs[ex.submit(get, f"{alternate}://{r['onion']}/")] = (r, alternate)
        for i, f in enumerate(cf.as_completed(futs), 1):
            r, alternate = futs[f]
            alt = f.result()
            alt["scheme"] = alternate
            current_scheme = "https" if len(r["onion"].split(".")[0]) == 56 else "http"
            current = {k: r.get(k) for k in ("status", "bytes", "title", "final_url", "ms", "error")}
            current["scheme"] = current_scheme
            attempts = [current, alt]
            best = max(attempts, key=lambda a: rank(a["status"]))
            if rank(alt["status"]) > rank(current["status"]):
                for k in ("status", "bytes", "title", "final_url", "ms", "error"):
                    r[k] = alt[k]
                r["scheme"] = alternate
                r["previous_status"] = current["status"]
            r["attempts"] = attempts
            results.append(r)
            if i % 50 == 0:
                print(f"  {i}/{len(selected)}")

    by_host = {r["onion"]: r for r in results}
    merged = [by_host.get(r["onion"], r) for r in rows]
    merged.sort(key=lambda r: (r["status"] == 0, r["onion"]))
    dst = OUT / "onions-dual.jsonl"
    dst.write_text("\n".join(json.dumps(r) for r in merged) + "\n", encoding="utf-8")
    up = [r for r in merged if r["status"] and r["status"] < 600]
    down = [r for r in merged if r["status"] == 0]
    print(f"wrote {dst}: {len(merged)} rows, {len(up)} reachable, {len(down)} unreachable")
    recovered = [r for r in merged if r.get("previous_status") == 0 and r["status"]]
    print(f"recovered from DOWN: {len(recovered)}")
    for r in recovered:
        print(f"  {r['status']} {r['onion']} {r['title'][:60]}")


if __name__ == "__main__":
    main()