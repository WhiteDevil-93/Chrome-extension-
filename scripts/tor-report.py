#!/usr/bin/env python3
"""Render the accumulated onion inventory as a full-address Markdown map.

Usage: C:/Python314/python.exe scripts/tor-report.py
Input:  redteam/scratch/tor-map/onions.jsonl
Output: redteam/scratch/tor-map/MAP.md and SUMMARY.md
"""
import json
import time
from collections import Counter
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
OUT = BASE / "redteam" / "scratch" / "tor-map"
rows = [json.loads(x) for x in (OUT / "onions.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
rows.sort(key=lambda r: (r["status"] == 0, r["category"], r["onion"]))
up = [r for r in rows if r["status"] and r["status"] < 600]
down = [r for r in rows if r["status"] == 0]
v2 = lambda r: len(r["onion"].split(".")[0]) == 16

def clean(s):
    return str(s or "").replace("|", "\\|").replace("\n", " ")[:100]

lines = [
    f"# Onion map — {time.strftime('%Y-%m-%d %H:%M')}",
    "",
    f"**{len(rows)} unique onions discovered; {len(up)} reachable; {len(down)} unreachable at probe time.**",
    "",
    "Discovery: directory/wiki sources plus recursive onion-link following from live pages. "
    "Every discovered v2/v3 hostname was probed over HTTP and HTTPS where needed. "
    "A DOWN result means no response during this sweep, not proof that the service is permanently offline.",
    "",
    "## Counts",
    "",
    f"- Reachable: {len(up)} (v2 {sum(map(v2, up))}, v3 {sum(1 for r in up if not v2(r))})",
    f"- Unreachable: {len(down)} (v2 {sum(map(v2, down))}, v3 {sum(1 for r in down if not v2(r))})",
    f"- HTTP status counts: {dict(Counter(r['status'] for r in rows))}",
    "- v2 onion services are deprecated by current Tor; their unreachable result is expected and is not a site-quality verdict.",
    "",
    "## Full inventory",
    "",
    "| Status | Onion | Title | Category | Source | Anchor/context |",
    "|---|---|---|---|---|---|",
]
for r in rows:
    status = str(r["status"]) if r["status"] else "DOWN"
    lines.append(f"| {status} | `{r['onion']}` | {clean(r['title'])} | {clean(r['category'])} | "
                 f"{clean(r['source'])} | {clean(r['anchor'])} |")
(OUT / "MAP.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

summary = [
    "# Onion sweep summary",
    "",
    f"Generated {time.strftime('%Y-%m-%d %H:%M')}.",
    "",
    f"- Inventory: **{len(rows)}** unique onions.",
    f"- Reachable: **{len(up)}**; unreachable at probe time: **{len(down)}**.",
    f"- Reachable v2/v3: **{sum(map(v2, up))}/{sum(1 for r in up if not v2(r))}**.",
    f"- Unreachable v2/v3: **{sum(map(v2, down))}/{sum(1 for r in down if not v2(r))}**.",
    "",
    "## Reachable by discovery category",
    "",
    "| Category | Reachable |",
    "|---|---:|",
]
for category, count in Counter(r["category"] for r in up).most_common():
    summary.append(f"| {category} | {count} |")
summary += [
    "",
    "## Notable reachable services",
    "",
    "| Onion | Title | Context |",
    "|---|---|---|",
]
keywords = ("forum", "hack", "leak", "card", "ransom", "breach", "xss", "nulled",
            "onionlinks", "index", "darknet", "market", "privacy", "mail", "vpn")
for r in up:
    text = " ".join(str(r.get(k, "")) for k in ("title", "anchor", "heading", "source")).lower()
    if any(w in text for w in keywords):
        summary.append(f"| `{r['onion']}` | {clean(r['title'])} | {clean(r['anchor'])} |")
summary += [
    "",
    "## Method and limits",
    "",
    "- Read-only GET probes; no registrations, logins, purchases, DMs, or file downloads.",
    "- Python requests used `socks5h://127.0.0.1:9056` (remote DNS through Tor).",
    "- Browser checks used the same dedicated Tor daemon; `check.torproject.org` reported `IsTor:true`.",
    "- Recursive discovery followed onion links only; it did not follow arbitrary clearnet links.",
    "- This is a discovered inventory, not a claim to enumerate every onion service on Tor.",
    "- Services behind JavaScript challenges may need a browser pass; status codes alone are not content validation.",
]
(OUT / "SUMMARY.md").write_text("\n".join(summary) + "\n", encoding="utf-8")
print(f"wrote MAP.md ({len(rows)} rows) and SUMMARY.md ({len(up)} reachable)")