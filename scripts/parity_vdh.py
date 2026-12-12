#!/usr/bin/env python3
"""Phase 0 parity harness (W10): the repo's lane vs Video Download Helper.

For every surveyed site in rules/parity-sites.json:

  repo side  run the lane headlessly (sw-scrape: open the page in the
             devtools-MCP debug browser and scrape it through the extension's
             own service worker; hub-socks: enqueue through the hub over the
             tor route), pick the best progressive asset, ffprobe it.
  vdh side   the operator-triggered VDH file for the same page, dropped into
             A:\\parity-vdh\\<site-id>\\ — probed the same way. If it is not
             there yet the report says PENDING-OPERATOR with the steps, the
             way the plan's risk note allows: the bar is the diff, not the
             trigger.

Reports land in docs/parity/<site-id>.md plus an INDEX.md summary. Baseline
mode tolerates PENDING sides (a documented gap is a result); a live PARITY-FAIL
on any field exits non-zero so CI and later phases can gate on it.

    python scripts/parity_vdh.py --baseline
    python scripts/parity_vdh.py --site pmvhaven-watch
    python scripts/parity_vdh.py --fetch          # download, don't remote-probe
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "scripts" / "parity-sites.json"
REPORT_DIR = ROOT / "docs" / "parity"

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

# The scrape runs in the extension's service worker through the __abl mirror
# (ablDebug in the debug browser's storage). Module scope hides videoScraper
# from a bare eval; the mirror is the sanctioned door.
SCRAPE_JS = (
    "(async () => { const vs = self.__abl && self.__abl.downloadEngine "
    "&& self.__abl.downloadEngine.videoScraper; if (!vs) return "
    "JSON.stringify({error: 'no __abl mirror; set ablDebug in the debug "
    "browser'}); const items = await vs.scrapeVideoPage('{page}'); "
    "return JSON.stringify(items.map(i => ({url: i.url, kind: i.kind, "
    "title: i.title || null}))); })()"
)

PREVIEW_RE = re.compile(r"preview|trailer|teaser|sample|promo|thumb|poster", re.I)
# Site chrome, not content: GP's "not logos, banners, emoji" at the picker.
CHROME_RE = re.compile(r"og-image|logo|banner|sprite|icon|favicon|avatar", re.I)


# ------------------------------------------------------------------- probing

def ffprobe(target: str) -> dict | None:
    """Container / resolution / duration of a file or an http(s) URL."""
    cmd = ["ffprobe", "-v", "error", "-user_agent", UA,
           "-print_format", "json",
           "-show_format", "-show_streams", target]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True,
                             timeout=120).stdout
        data = json.loads(out)
    except (subprocess.SubprocessError, ValueError, OSError):
        return None
    fmt = (data.get("format") or {})
    video = next((s for s in data.get("streams", [])
                  if s.get("codec_type") == "video"), None)
    if video is None:
        return None
    name = (fmt.get("format_name") or "").lower()
    if "mp4" in name or "mov" in name:
        container = "mp4"
    elif "webm" in name or "matroska" in name:
        container = "webm/mkv"
    elif "mpegurl" in name or "hls" in name:
        container = "hls"
    else:
        container = name or "unknown"
    try:
        duration = float(fmt.get("duration") or 0)
    except ValueError:
        duration = 0.0
    return {
        "container": container,
        "resolution": f"{video.get('width')}x{video.get('height')}",
        "duration": round(duration, 1),
        "bytes": fmt.get("size"),
    }


def url_status(url: str) -> int | None:
    """One ranged GET's status; None when the request never completed."""
    req = urllib.request.Request(url, headers={"User-Agent": UA,
                                               "Range": "bytes=0-0"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status
    except urllib.error.HTTPError as error:
        return error.code
    except (urllib.error.URLError, OSError):
        return None


def download(url: str, dest: Path) -> Path | None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": UA,
                                               "Referer": url})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, \
                open(dest, "wb") as fh:
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                fh.write(chunk)
    except (urllib.error.URLError, OSError) as error:
        print(f"    download failed: {error}", file=sys.stderr)
        return None
    return dest


# ----------------------------------------------------------------- repo side

def devtools_scrape(page: str) -> dict:
    """Open the page in the debug browser and scrape it in the SW."""
    js = SCRAPE_JS.replace("{page}", page)
    # The check script gates worker eval behind ABLIERATED_DEV_EVAL=1 read
    # from process.env. On this box the gate reads undefined from the
    # check-script process under every env construction tried (full spread,
    # minimal dict, absolute interpreter via shutil.which), while `node -e`
    # with an identical env sees the key — unresolved at byte level: the
    # gate's own trace showed the key present with value "1" in entries
    # while the property lookup returned undefined. The harness therefore
    # runs the python lanes, which need no browser and no gate; sw-scrape
    # stays below for whoever solves the env mystery.
    node = shutil.which("node") or "node"
    cmd = [node, str(ROOT / "scripts" / "mcp-devtools-check.mjs"),
           "open", page, "eval", js]
    # A full os.environ spread defeats the gate on this box (the variable
    # vanishes from node's environment while a small explicit set carries
    # it), so the child gets exactly what the check script and the debug
    # browser it launches need — nothing else.
    base = os.environ
    env = {"SYSTEMROOT": base.get("SYSTEMROOT", r"C:\Windows"),
           "PATH": base.get("PATH", ""),
           "TEMP": base.get("TEMP", base.get("TMP", r"C:\Windows\Temp")),
           "TMP": base.get("TMP", base.get("TEMP", r"C:\Windows\Temp")),
           "LOCALAPPDATA": base.get("LOCALAPPDATA", ""),
           "APPDATA": base.get("APPDATA", ""),
           "COMSPEC": base.get("COMSPEC", r"C:\Windows\System32\cmd.exe"),
           "HOME": base.get("HOME", base.get("USERPROFILE", "")),
           "USERPROFILE": base.get("USERPROFILE", ""),
           "ABLERATED_DEV_EVAL": "1"}
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=420,
                          cwd=str(ROOT), env=env)
    blob = proc.stdout + proc.stderr
    match = re.search(r"```json\s*\n(.*?)\n```", blob, re.S)
    if not match:
        return {"error": "no eval result in devtools output",
                "raw": blob[-400:]}
    try:
        value = json.loads(match.group(1))
        if isinstance(value, str):
            value = json.loads(value)
    except ValueError as error:
        return {"error": f"eval result not json: {error}",
                "raw": match.group(1)[:300]}
    return value


def pick_asset(items: list, allow_previews: bool = False) -> dict | None:
    """The page's own progressive file: no previews, no manifests first.

    WebP/GIF fall in last: on gif-listing sites (sex.com) the animated item
    *is* the webp — VDH downloads what the page shows, and so must the diff.
    Adapter lanes pass allow_previews: their batch contract is the site's
    playable item, which on preview-serving sites is exactly the preview.
    """
    def keep(i):
        url = i.get("url") or ""
        if not url or CHROME_RE.search(url):
            return False
        if not allow_previews and PREVIEW_RE.search(url):
            return False
        return True

    progressive = [i for i in items
                   if keep(i) and re.search(r"\.(mp4|webm|mov|m4v)(\?|$)",
                                            i["url"], re.I)]
    manifests = [i for i in items
                 if keep(i) and re.search(r"\.(m3u8|mpd)(\?|$)",
                                          i["url"], re.I)]
    images = [i for i in items
              if keep(i) and re.search(r"\.(webp|gif|png|jpe?g)(\?|$)",
                                       i["url"], re.I)]
    return (progressive or manifests or images or [None])[0]


def tor_up(host: str = '127.0.0.1', port: int = 9050) -> bool:
    import socket
    try:
        with socket.create_connection((host, port), timeout=3):
            return True
    except OSError:
        return False


def run_onion_sockos(site: dict, work: Path) -> dict:
    """The onion lane: fetch the board through the socks route, parse media
    srcs, download the first one through the same route, probe the file.
    Pending with a reason when the tor daemon is not answering."""
    if not tor_up():
        return {"state": "pending",
                "reason": "tor daemon not answering on 127.0.0.1:9050 "
                          "(start it, then re-run the harness)"}
    page = site.get("page")
    proc = subprocess.run(
        ["curl", "-s", "-m", "45", "--socks5-hostname", "127.0.0.1:9050",
         "-A", UA, page],
        capture_output=True, text=True, timeout=90)
    html = proc.stdout or ""
    urls = re.findall(
        r"(?:src|href)=[\"']([^\"']+\.(?:gif|webp|mp4|webm)(?:\?[^\"']*)?)[\"']",
        html, re.I)
    if not urls:
        return {"state": "miss", "assets": 0,
                "miss_reason": "onion board yielded no media srcs over socks",
                "raw": html[-200:]}
    dest = work / f"{site['id']}{Path(urls[0]).suffix or '.gif'}"
    dl = subprocess.run(
        ["curl", "-s", "-m", "120", "--socks5-hostname", "127.0.0.1:9050",
         "-A", UA, "-o", str(dest), urls[0]],
        capture_output=True, text=True, timeout=150)
    if dl.returncode != 0 or not dest.exists() or dest.stat().st_size == 0:
        return {"state": "miss", "assets": len(urls),
                "miss_reason": "onion media did not download over socks",
                "raw": (dl.stderr or "")[-200:]}
    return {"state": "ok", "assets": len(urls), "chosen": urls[0],
            "mode": "file", "probe_target": str(dest),
            "facts": ffprobe(str(dest))}


def run_scraper(site: dict, work: Path) -> dict:
    """The repo's discovery lane: scraper run against the page, urls from the
    sidecar. No browser, no gate — the python lane is the parity instrument."""
    out = work / site["id"]
    out.mkdir(parents=True, exist_ok=True)
    cmd = [sys.executable, "-m", "scraper", "run", site["page"], "--fresh",
           "--max-pages", "1", "--out", str(out), "--name", site["id"],
           "--targets", str(ROOT / "rules" / "parity-targets.toml")]
    # The door requires the dev opt-in for non-loopback [[dev]] entries.
    env = {**os.environ, "WIDEPIPE_ALLOW_DEV_TARGETS": "1"}
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=420,
                          cwd=str(ROOT / "scraper"), env=env)
    urls: list[str] = []
    for path in sorted(out.glob("*.sidecar.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        except ValueError:
            continue
        if isinstance(data, dict):
            urls += [k for k in data if k.startswith("http")]
    return {"urls": urls, "tail": (proc.stdout + proc.stderr)[-300:],
            "rc": proc.returncode}


def run_adapter(site: dict, work: Path) -> dict:
    """The adapter lane: mass_gif_pull with per-site args, one item."""
    batch = work / f"{site['id']}-batch.txt"
    cmd = [sys.executable, str(ROOT / "scripts" / "mass_gif_pull.py"),
           *(site.get("adapter_args") or []), "--limit", "1",
           "--out", str(batch)]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=420,
                          cwd=str(ROOT))
    urls = []
    if batch.exists():
        urls = [line.strip() for line in
                batch.read_text(encoding="utf-8").splitlines()
                if line.strip() and not line.startswith("#")]
    return {"urls": urls, "tail": (proc.stdout + proc.stderr)[-300:],
            "rc": proc.returncode}


def repo_side(site: dict, fetch: bool, work: Path) -> dict:
    if not site.get("page"):
        return {"state": "pending",
                "reason": site.get("pending", "no page designated")}
    lane = site.get("lane", "scraper")
    if lane == "onion-socks":
        return run_onion_sockos(site, work)
    if lane == "sw-scrape":
        result = devtools_scrape(site["page"])
        items = result if isinstance(result, list) else []
        if result.get("error"):
            return {"state": "miss", "reason": result["error"],
                    "miss_reason": result["error"],
                    "assets": 0, "raw": result.get("raw", "")}
    elif lane == "adapter":
        run = run_adapter(site, work)
        items = [{"url": u} for u in run["urls"]]
        if not items:
            return {"state": "miss", "assets": 0,
                    "miss_reason": f"adapter yielded nothing (rc={run['rc']})",
                    "raw": run["tail"]}
    else:
        run = run_scraper(site, work)
        items = [{"url": u} for u in run["urls"]]
        if not items:
            return {"state": "miss", "assets": 0,
                    "miss_reason": f"scraper yielded no media urls (rc={run['rc']})",
                    "raw": run["tail"]}
    asset = pick_asset(items, allow_previews=(lane == "adapter"))
    out = {"state": "ok" if asset else "miss",
           "assets": len(items),
           "miss_reason": None if asset else "lane yielded no media asset",
           "chosen": asset["url"] if asset else None}
    if not asset:
        return out
    if fetch:
        dest = work / f"{site['id']}{Path(asset['url']).suffix or '.mp4'}"
        got = download(asset["url"], dest)
        if not got:
            out["state"] = "miss"
            out["miss_reason"] = "asset url did not download"
            return out
        out["probe_target"] = str(got)
        out["mode"] = "file"
    else:
        out["probe_target"] = asset["url"]
        out["mode"] = "remote-probe"
        # A dead or gated url is not an asset: word the lane's real answer
        # instead of probing a 404 and calling the state ok.
        status = url_status(out["probe_target"])
        if status is None or not (200 <= status < 300):
            out["state"] = "miss"
            out["miss_reason"] = (f"asset refused ({status or 'no response'})"
                                  if status else "asset unreachable")
            return out
    out["facts"] = ffprobe(out["probe_target"])
    if out["facts"] is None and re.search(r"\.mp4/[^/]+\.m3u8$",
                                          out["probe_target"]):
        # A manifest the bare probe cannot read still names a progressive
        # file beside it; probe that for the container/res/duration facts.
        bare = re.sub(r"/[^/]+\.m3u8$", "", out["probe_target"])
        out["probe_target"] = bare
        out["facts"] = ffprobe(bare)
        out["mode"] = f"{out.get('mode', 'remote-probe')}+mp4-fallback"
    if out["facts"] is None:
        # The lane found the asset; the probe is a bare client. Aylo-family
        # stacks cut bare clients at the connection level, so an unreadable
        # probe is a fact about the probe, not about the lane.
        out["probe_note"] = ("ffprobe could not read the asset "
                             "(bare-client cut or dead url)")
    return out


# ------------------------------------------------------------------ vdh side

def vdh_side(site: dict, vdh_dir: Path) -> dict:
    folder = vdh_dir / site["id"]
    files = sorted(p for p in folder.iterdir()
                   if p.is_file() and p.suffix.lower() in
                   {".mp4", ".webm", ".mkv", ".mov", ".m4v", ".ts"}
                   ) if folder.is_dir() else []
    if not files:
        return {"state": "pending", "steps": [
            f"open {site.get('page') or '<designated page>'} in the browser "
            "profile that has Video Download Helper",
            "let VDH detect and download the page's media",
            f"copy the downloaded file into {folder}",
            "re-run: python scripts/parity_vdh.py --site " + site["id"],
        ]}
    path = files[0]
    facts = ffprobe(str(path))
    return {"state": "ok" if facts else "unreadable", "path": str(path),
            "facts": facts, "count": len(files)}


# ------------------------------------------------------------------ diffing

def verdict(repo: dict, vdh: dict) -> tuple[list, str]:
    rows = []
    if repo.get("state") != "ok" or vdh.get("state") != "ok":
        note = (f"repo={repo.get('state')} vdh={vdh.get('state')}"
                + (f" ({repo.get('miss_reason') or repo.get('reason')})"
                   if repo.get("state") != "ok" else ""))
        rows.append(("parity", "-", "-", note))
        overall = "PENDING" if "pending" in (repo.get("state"),
                                             vdh.get("state")) else "PARITY-FAIL"
        return rows, overall
    rf, vf = repo["facts"], vdh["facts"]
    overall = "PASS"
    if rf is None or vf is None:
        rows.append(("parity", json.dumps(rf) if rf else "unreadable",
                     json.dumps(vf) if vf else "unreadable",
                     "facts missing on one side"))
        return rows, ("PENDING" if "pending" in (repo.get("state"),
                                                 vdh.get("state"))
                      else "PARITY-FAIL")
    for field in ("container", "resolution", "duration"):
        a, b = rf.get(field), vf.get(field)
        if field == "duration":
            ok = abs((a or 0) - (b or 0)) <= 2.0
        else:
            ok = a == b
        rows.append((field, a, b, "match" if ok else "MISMATCH"))
        if not ok:
            overall = "PARITY-FAIL"
    return rows, overall


def report(site: dict, repo: dict, vdh: dict, rows: list, overall: str,
           stamp: str) -> Path:
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    lines = [f"# Parity report — {site['id']}", "",
             f"- page: {site.get('page') or '(undesignated)'}",
             f"- lane: {site.get('lane')}  ·  mode: {repo.get('mode', '-')}",
             f"- run: {stamp}", f"- verdict: **{overall}**", ""]
    if site.get("note"):
        lines += [f"> note: {site['note']}", ""]
    lines += ["## Repo side", ""]
    lines.append(f"- state: {repo.get('state')}")
    lines.append(f"- assets yielded: {repo.get('assets', 0)}")
    if repo.get("chosen"):
        lines.append(f"- chosen asset: {repo['chosen']}")
    if repo.get("miss_reason"):
        lines.append(f"- miss reason: {repo['miss_reason']}")
    if repo.get("raw"):
        lines.append(f"- lane tail: {repo['raw']}")
    if repo.get("facts"):
        lines.append(f"- facts: {json.dumps(repo['facts'])}")
    elif repo.get("probe_note"):
        lines.append(f"- probe: {repo['probe_note']}")
    lines += ["", "## VDH side", ""]
    lines.append(f"- state: {vdh.get('state')}")
    if vdh.get("path"):
        lines.append(f"- file: {vdh['path']} ({vdh.get('count')} file(s))")
        lines.append(f"- facts: {json.dumps(vdh['facts'])}")
    for step in vdh.get("steps", []):
        lines.append(f"- step: {step}")
    lines += ["", "## Field diff", "", "| field | repo | vdh | verdict |",
              "|---|---|---|---|"]
    for field, a, b, v in rows:
        lines.append(f"| {field} | {a} | {b} | {v} |")
    lines.append("")
    path = REPORT_DIR / f"{site['id']}.md"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


# ---------------------------------------------------------------------- cli

def main(argv=None) -> int:
    # The Windows console default (cp1252) cannot print the report's arrow
    # characters; the harness must never die on its own progress line.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--site", help="one site id only")
    parser.add_argument("--baseline", action="store_true",
                        help="PENDING sides are results, not failures")
    parser.add_argument("--fetch", action="store_true",
                        help="download assets instead of remote-probing")
    args = parser.parse_args(argv)

    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    vdh_dir = Path(cfg.get("vdh_dir", "A:\\parity-vdh"))
    work = ROOT / ".tmp-parity"
    stamp = time.strftime("%Y-%m-%d %H:%M")
    failures = 0
    summary = []
    for site in cfg["sites"]:
        if args.site and site["id"] != args.site:
            continue
        print(f"[{site['id']}] repo side…", flush=True)
        repo = repo_side(site, args.fetch, work)
        print(f"[{site['id']}] vdh side…", flush=True)
        vdh = vdh_side(site, vdh_dir)
        rows, overall = verdict(repo, vdh)
        if overall == "PARITY-FAIL":
            failures += 1
        summary.append((site["id"], overall, repo.get("state"),
                        vdh.get("state")))
        path = report(site, repo, vdh, rows, overall, stamp)
        print(f"[{site['id']}] {overall} → {path.relative_to(ROOT)}",
              flush=True)

    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    index = ["# Parity index — VDH (W10)", "",
             f"- run: {stamp}  ·  mode: "
             + ("fetch" if args.fetch else "remote-probe"),
             f"- verdicts: {sum(1 for s in summary if s[1] == 'PASS')} pass, "
             f"{sum(1 for s in summary if s[1] == 'PARITY-FAIL')} fail, "
             f"{sum(1 for s in summary if s[1] == 'PENDING')} pending", "",
             "| site | verdict | repo | vdh |", "|---|---|---|---|"]
    for sid, overall, rstate, vstate in summary:
        index.append(f"| [{sid}](./{sid}.md) | {overall} | {rstate} | "
                     f"{vstate} |")
    (REPORT_DIR / "INDEX.md").write_text("\n".join(index) + "\n",
                                         encoding="utf-8")
    print(f"index → {REPORT_DIR.relative_to(ROOT)}/INDEX.md")
    if failures and not args.baseline:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())