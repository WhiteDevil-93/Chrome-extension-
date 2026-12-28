#!/usr/bin/env python3
"""Expand tor-map's onion inventory by following onion links on live pages.

Reads redteam/scratch/tor-map/onions.jsonl, fetches reachable onion pages,
extracts every v2/v3 .onion hostname, probes newly discovered services, and
writes the same JSONL/MAP outputs plus onions-context.jsonl. No logins, no
form submissions, no downloads, and no clearnet link following.

Usage: TOR_SOCKS_PORT=9056 C:/Python314/python.exe scripts/tor-expand.py
"""
import concurrent.futures as cf
import json
import os
import re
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
ONION_RE = re.compile(r"\b([a-z2-7]{16}\.onion|[a-z2-7]{56}\.onion)\b", re.I)
MAX_NEW = 1200


def get(url, timeout=25):
    try:
        r = requests.get(url, headers=HDRS, proxies=PX, timeout=timeout,
                         verify=False, allow_redirects=True)
        return r.status_code, r.text, r.url, None
    except Exception as e:
        return 0, "", url, repr(e)[:140]


def probe(host):
    scheme = "https" if len(host.split(".")[0]) == 56 else "http"
    url = f"{scheme}://{host}/"
    t0 = time.time()
    code, text, final, err = get(url)
    title = ""
    m = re.search(r"<title[^>]*>(.*?)</title>", text[:6000], re.S | re.I)
    if m:
        title = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", m.group(1))).strip()[:100]
    return {"onion": host, "status": code, "bytes": len(text), "title": title,
            "final_url": final, "ms": int((time.time() - t0) * 1000),
            "error": err or None}, text


def main():
    path = OUT / "onions.jsonl"
    rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    by_host = {r["onion"]: r for r in rows}
    contexts = {}
    cp = OUT / "onions-context.jsonl"
    if cp.exists():
        for line in cp.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                contexts[r["onion"]] = r
    for r in rows:
        contexts.setdefault(r["onion"], {k: r.get(k, "") for k in
                                         ("onion", "source", "category", "heading", "anchor")})

    print(f"starting with {len(by_host)} onions; probing live pages for more links")
    live = [r for r in rows if r["status"] and r["status"] < 600]
    discovered = {}
    with cf.ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(get, f"{r.get('scheme') or ('https' if len(r['onion'].split('.')[0]) == 56 else 'http')}://{r['onion']}/", 35): r for r in live}
        for f in cf.as_completed(futs):
            r = futs[f]
            code, text, final, err = f.result()
            if not text:
                continue
            for m in ONION_RE.finditer(text):
                host = m.group(1).lower()
                if host not in by_host and host not in discovered:
                    discovered[host] = {
                        "onion": host, "source": f"linked:{r['onion']}",
                        "category": "linked", "heading": "",
                        "anchor": "linked from live onion page",
                    }
            print(f"  {r['onion'][:24]}… {code} {len(text)}b -> {len(discovered)} new")

    print(f"discovered {len(discovered)} new onions; probing them")
    new_rows = []
    with cf.ThreadPoolExecutor(max_workers=10) as ex:
        futs = {ex.submit(probe, h): h for h in list(discovered)[:MAX_NEW]}
        done = 0
        for f in cf.as_completed(futs):
            res, _ = f.result()
            h = futs[f]
            res.update({k: discovered[h][k] for k in ("source", "category", "heading", "anchor")})
            new_rows.append(res)
            done += 1
            if done % 50 == 0:
                print(f"  {done}/{len(futs)}")

    all_rows = rows + new_rows
    all_rows.sort(key=lambda r: (r["status"] == 0, r["onion"]))
    path.write_text("\n".join(json.dumps(r) for r in all_rows) + "\n", encoding="utf-8")
    for h, r in discovered.items():
        contexts.setdefault(h, r)
    cp.write_text("\n".join(json.dumps(r) for r in contexts.values()) + "\n", encoding="utf-8")

    up = [r for r in all_rows if r["status"] and r["status"] < 600]
    down = [r for r in all_rows if r["status"] == 0]
    lines = [f"# Onion map — {time.strftime('%Y-%m-%d %H:%M')}", "",
             f"{len(all_rows)} unique onions; {len(up)} reachable, {len(down)} unreachable.",
             "Recursive onion-link discovery included; no clearnet link following.", "",
             "| Status | Onion | Title | Category | Source | Anchor |", "|---|---|---|---|---|---|"]
    for r in all_rows:
        st = str(r["status"]) if r["status"] else "DOWN"
        lines.append(f"| {st} | `{r['onion'][:30]}…` | {r['title'][:40]} | {r['category']} | "
                     f"{r['source']} | {r['anchor'][:35]} |")
    (OUT / "MAP.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {len(all_rows)} rows: {len(up)} reachable, {len(down)} unreachable")


if __name__ == "__main__":
    main()