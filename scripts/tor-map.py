#!/usr/bin/env python3
"""tor-map.py — broad onion-service sweep.

1. Pulls directory sources (wikis, dark.fail, Dread boards, local evidence).
2. Extracts every .onion hostname with source + category context.
3. Probes each unique onion (status, title, size, redirects) over the repo's
   Tor SOCKS5 daemon (127.0.0.1:9055). socks5h = remote DNS, no local leaks.
4. Writes onions.jsonl + MAP.md.

Read-only: GET only, no logins, no downloads. Re-run safe.

Usage: C:/Python314/python.exe scripts/tor-map.py [--probe-only] [--workers N]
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
EVIDENCE = BASE / "redteam" / "scratch" / "tor-research"
OUT.mkdir(parents=True, exist_ok=True)

TOR_PORT = os.environ.get("TOR_SOCKS_PORT", "9055")
PX = {"http": f"socks5h://127.0.0.1:{TOR_PORT}", "https": f"socks5h://127.0.0.1:{TOR_PORT}"}
UA = "Mozilla/5.0 (Windows NT 10.0; rv:135.0) Gecko/20100101 Firefox/135.0"
HDRS = {"User-Agent": UA}

ONION_RE = re.compile(r"\b([a-z2-7]{16}\.onion|[a-z2-7]{56}\.onion)\b")

# (name, url, category)
SOURCES = [
    ("darkfail-main", "https://dark.fail/", "directory"),
    ("darkfail-mirrors", "https://dark.fail/mirrors.txt", "directory"),
    ("hiddenwiki-com", "https://thehiddenwiki.com/", "wiki-mirror"),
    ("hiddenwiki-onion", "http://zqktlwiuavvvqqt4ybvgvi7tyo4hjl5xgfuvpdf6otjiycgwqbym2qad.onion/wiki/index.php/Main_Page", "wiki"),
    ("darkwebpug", "http://jgwe5cjqdbyvudjqskaajbfibfewew4pndx52dye7ug3mt3jimmktkid.onion/", "wiki"),
    ("another-hiddenwiki", "http://2jwcnprqbugvyi6ok2h2h7u26qc6j5wxm7feh3znlh2qu3h6hjld4kyd.onion/", "wiki"),
    ("onionlinks", "http://s4k4ceiapwwgcm3mkb6e4diqecpo7kvdnfr5gg7sph7jjppqkvwwqtyd.onion/", "directory"),
    ("shadowwiki", "http://zsxjtsgzborzdllyp64c6pwnjz5eic76bsksbxzqefzogwcydnkjy3yd.onion/", "wiki"),
    ("ahmia", "https://ahmia.fi/", "search-engine"),
    ("dread-recon", "https://dreadohblesmagfagqup24vw7catlvmqhhce5itz7wxr4vffgemjzaad.onion/d/Recon", "forum"),
    ("dread-hacking", "https://dreadohblesmagfagqup24vw7catlvmqhhce5itz7wxr4vffgemjzaad.onion/d/hacking", "forum"),
    ("dread-opsec", "https://dreadohblesmagfagqup24vw7catlvmqhhce5itz7wxr4vffgemjzaad.onion/d/OpSec", "forum"),
]

LOCAL_EVIDENCE = [
    "hw-onion.html", "5523453c.html", "d941b1c2.html", "dread-browser.html",
    "dread-all.html", "dread-hacking.html", "dread-opsec.html", "dread-psa.html",
    "dread-forumlinks.html", "hacktown-home.html", "ransomware.html", "bashe.html",
    "exploitin.html", "darkforums.html", "lolz.html", "niflheim.html",
    "patched.html", "rw-clop.html", "dread-new.html",
]


def fetch(name, url, category):
    try:
        r = requests.get(url, headers=HDRS, proxies=PX, timeout=60, verify=False)
        p = OUT / "sources" / f"{name}.html"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(r.text, encoding="utf-8", errors="replace")
        return name, url, category, r.status_code, len(r.text), None
    except Exception as e:
        return name, url, category, 0, 0, repr(e)[:120]


def heading_context(html, pos):
    """Nearest preceding h1-h4 text, for category context."""
    best = ""
    for m in re.finditer(r"<h[1-4][^>]*>(.*?)</h[1-4]>", html[:pos], re.S):
        t = re.sub(r"<[^>]+>", "", m.group(1)).strip()
        if t:
            best = t
    return best[:60]


def anchor_context(html, pos):
    """Text of the <a> whose href contains the match at pos."""
    start = html.rfind("<a", 0, pos)
    end = html.find("</a>", pos)
    if start >= 0 and end > pos:
        t = re.sub(r"<[^>]+>", "", html[start:end])
        return re.sub(r"\s+", " ", t).strip()[:80]
    return ""


def extract(html, source, category):
    found = []
    for m in ONION_RE.finditer(html):
        host = m.group(1)
        found.append({
            "onion": host,
            "source": source,
            "category": category,
            "heading": heading_context(html, m.start()),
            "anchor": anchor_context(html, m.start()),
        })
    return found


def probe(host):
    scheme = "https" if len(host.split(".")[0]) == 56 else "http"
    url = f"{scheme}://{host}/"
    t0 = time.time()
    try:
        r = requests.get(url, headers=HDRS, proxies=PX, timeout=25,
                         verify=False, allow_redirects=True)
        title = ""
        m = re.search(r"<title[^>]*>(.*?)</title>", r.text[:5000], re.S | re.I)
        if m:
            title = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", m.group(1))).strip()[:100]
        return {"onion": host, "status": r.status_code, "bytes": len(r.text),
                "title": title, "final_url": r.url, "ms": int((time.time() - t0) * 1000),
                "error": None}
    except Exception as e:
        err = repr(e)
        short = "socks-unreachable" if "SOCKS5" in err or "Host unreachable" in err else err[:100]
        return {"onion": host, "status": 0, "bytes": 0, "title": "",
                "final_url": "", "ms": int((time.time() - t0) * 1000), "error": short}


def main():
    probe_only = "--probe-only" in sys.argv
    workers = 10
    if "--workers" in sys.argv:
        workers = int(sys.argv[sys.argv.index("--workers") + 1])

    records = []  # context records
    if not probe_only:
        print("== fetching directory sources ==")
        with cf.ThreadPoolExecutor(max_workers=6) as ex:
            futs = [ex.submit(fetch, *s) for s in SOURCES]
            for f in cf.as_completed(futs):
                name, url, cat, code, size, err = f.result()
                print(f"  {name:22s} {code} {size:>8}b {err or ''}")

        for name, url, cat, code, size, err in [f.result() for f in futs]:
            if err:
                continue
            p = OUT / "sources" / f"{name}.html"
            records += extract(p.read_text(encoding="utf-8", errors="replace"), name, cat)

        print("== merging local evidence ==")
        for fn in LOCAL_EVIDENCE:
            p = EVIDENCE / fn
            if p.exists():
                records += extract(p.read_text(encoding="utf-8", errors="replace"),
                                   f"evidence:{fn}", "evidence")

    # dedupe by onion, keep first context
    uniq = {}
    for r in records:
        uniq.setdefault(r["onion"], r)
    print(f"== {len(uniq)} unique onions ==")

    (OUT / "onions-context.jsonl").write_text(
        "\n".join(json.dumps(r) for r in uniq.values()), encoding="utf-8")

    print(f"== probing {len(uniq)} onions ({workers} workers) ==")
    results = []
    with cf.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(probe, h): h for h in uniq}
        done = 0
        for f in cf.as_completed(futs):
            res = f.result()
            res.update({k: uniq[res["onion"]][k] for k in ("source", "category", "heading", "anchor")})
            results.append(res)
            done += 1
            if done % 25 == 0:
                print(f"  {done}/{len(uniq)}")

    results.sort(key=lambda r: (r["status"] == 0, r["onion"]))
    with open(OUT / "onions.jsonl", "w", encoding="utf-8") as fh:
        for r in results:
            fh.write(json.dumps(r) + "\n")

    up = [r for r in results if r["status"] and r["status"] < 500]
    down = [r for r in results if r["status"] == 0]
    print(f"== done: {len(up)} reachable, {len(down)} unreachable ==")

    # MAP.md
    lines = ["# Onion map — %s" % time.strftime("%Y-%m-%d %H:%M"),
             "",
             f"{len(results)} unique onions from {len(uniq) and 'directory+evidence'} sources.",
             f"{len(up)} reachable, {len(down)} unreachable at probe time.",
             "",
             "| Status | Onion | Title | Category | Source | Anchor |",
             "|---|---|---|---|---|---|"]
    for r in results:
        st = f"{r['status']}" if r["status"] else "DOWN"
        lines.append(f"| {st} | `{r['onion'][:30]}…` | {r['title'][:40]} | "
                     f"{r['category']} | {r['source']} | {r['anchor'][:35]} |")
    (OUT / "MAP.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"== wrote {OUT/'MAP.md'} and {OUT/'onions.jsonl'} ==")


if __name__ == "__main__":
    main()