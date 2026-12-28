#!/usr/bin/env python3
"""Map adult onion services using metadata only; prepare reporting candidates.

- Fetches HTML only (streamed, capped); never requests images/videos.
- Uses the repo Tor daemon through socks5h (remote DNS).
- Combines the existing onion inventory with live directory links and the
  Hidden Wiki Erotica section.
- Writes adult-map.jsonl, ADULT_MAP.md, and REPORTING_CANDIDATES.md.
- Flags possible CSAM/NCII signals for human review; does not decide legality.

Usage: TOR_SOCKS_PORT=9056 C:/Python314/python.exe scripts/tor-adult-map.py
"""
import concurrent.futures as cf
import html as html_lib
import json
import os
import re
import time
from pathlib import Path

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
BASE = Path(__file__).resolve().parent.parent
OUT = BASE / "redteam" / "scratch" / "tor-adult"
OUT.mkdir(parents=True, exist_ok=True)
MAIN = BASE / "redteam" / "scratch" / "tor-map" / "onions.jsonl"
PORT = os.environ.get("TOR_SOCKS_PORT", "9055")
PX = {"http": f"socks5h://127.0.0.1:{PORT}", "https": f"socks5h://127.0.0.1:{PORT}"}
HDRS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; rv:135.0) Gecko/20100101 Firefox/135.0",
        "Accept": "text/html,application/xhtml+xml"}
ONION_RE = re.compile(r"\b([a-z2-7]{16}\.onion|[a-z2-7]{56}\.onion)\b", re.I)
A_LINK_RE = re.compile(r"<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", re.S | re.I)
HEADING_RE = re.compile(r"<h([1-4])[^>]*>(.*?)</h\1>", re.S | re.I)
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.S | re.I)

# Strong signals are deliberately metadata-based. Brand names catch sites whose
# title is just "Videos" while the directory anchor carries the description.
STRONG_RE = re.compile(
    r"\b(porn|pornography|erotic|erotica|adult|xxx|sex|sexual|nude|naked|cams?|"
    r"teen|teens|kids?|child|children|pedo|paedophilia|rape|raped|forced|"
    r"hardcore|softcore|lingerie|fetish|bds?m|couples?|amateur|tube|hub|fap|"
    r"boobs?|tits|pussy|cock|dick|vagina|anal|oral|blowjob|cum|orgy|threesome|"
    r"lactation|semen|ejaculat\w*|chaturbate|cp)\b", re.I)
BRAND_RE = re.compile(
    r"banflix|bangbros|faphouse|pedoasylum|rapedbt|childpo|darkhub|forbidd|"
    r"kidflix|lolifox|pornsn|myboys|myteens|pureyoung|cphub|te enporn|"
    r"semenalert|ejaculatel|njbpph", re.I)
CSAM_RE = re.compile(r"\b(cp|child|children|kids?|teen|teens|pedo|paedophilia|underage|young|loli|lolicon|myboys|myteens|pureyoung|cphub|kidflix|lolifox|8-17|yrs)\b|\b(childpo|childhub|kidsparty|kidsbin|forbidd)\b", re.I)
NCII_RE = re.compile(r"\b(rape|raped|forced|non.?consensual)\b|incest", re.I)
AGE_RE = re.compile(r"\b(petite|fresh|kitten|young|youngest)\b", re.I)
ADULT_CONTEXT_RE = re.compile(
    r"\b(porn|pornography|erotic|erotica|adult|xxx|sex|sexual|nude|naked|cams?|"
    r"hardcore|softcore|lingerie|fetish|bds?m|couples?|amateur|tube|hub|fap|"
    r"boobs?|tits|pussy|cock|dick|vagina|anal|oral|blowjob|cum|orgy|threesome|"
    r"lactation|semen|ejaculat\w*|chaturbate)\b", re.I)


def clean(value):
    value = html_lib.unescape(str(value or ""))
    value = re.sub(r"<[^>]+>", " ", value)
    return re.sub(r"\s+", " ", value).strip()


def get_html(url, timeout=25, cap=1_500_000):
    """Return status/final URL/text without downloading non-HTML media."""
    t0 = time.time()
    try:
        r = requests.get(url, headers=HDRS, proxies=PX, timeout=timeout,
                         verify=False, allow_redirects=True, stream=True)
        ctype = r.headers.get("Content-Type", "").lower()
        if not ("html" in ctype or "text/plain" in ctype):
            r.close()
            return {"status": r.status_code, "final_url": r.url, "text": "",
                    "content_type": ctype, "ms": int((time.time() - t0) * 1000),
                    "error": "non-html"}
        chunks = []
        total = 0
        for chunk in r.iter_content(65536):
            if not chunk:
                continue
            chunks.append(chunk)
            total += len(chunk)
            if total >= cap:
                break
        r.close()
        text = b"".join(chunks).decode("utf-8", errors="replace")
        return {"status": r.status_code, "final_url": r.url, "text": text,
                "content_type": ctype, "ms": int((time.time() - t0) * 1000),
                "error": None, "bytes_read": total}
    except Exception as e:
        return {"status": 0, "final_url": url, "text": "", "content_type": "",
                "ms": int((time.time() - t0) * 1000), "error": repr(e)[:160]}


def title_of(text):
    m = TITLE_RE.search(text[:10000])
    return clean(m.group(1))[:140] if m else ""


def heading_before(text, pos):
    found = ""
    for m in HEADING_RE.finditer(text[:pos]):
        found = clean(m.group(2))[:100]
    return found


def context_around(text, start, end):
    # Prefer the nearest enclosing list/table/card container. If none is
    # usable, stop at the next link/container instead of absorbing adjacent
    # directory entries into this service's evidence.
    containers = []
    for tag in ("li", "tr", "div"):
        container_start = text.rfind(f"<{tag}", 0, start)
        container_end = text.find(f"</{tag}>", end)
        if container_start >= 0 and container_end > end and container_end - container_start < 5000:
            containers.append((container_start, container_end))
    if containers:
        container_start, container_end = max(containers, key=lambda pair: pair[0])
        return clean(text[container_start:container_end])
    boundaries = []
    for token in ("<a", "<li", "<tr", "<div", "<br"):
        pos = text.find(token, end)
        if pos >= 0:
            boundaries.append(pos)
    context_end = min(boundaries) if boundaries else min(len(text), end + 500)
    return clean(text[start:context_end])


def signals(text):
    found = []
    for regex, label in ((STRONG_RE, "metadata"), (BRAND_RE, "brand"), (AGE_RE, "age-term")):
        m = regex.search(text)
        if m:
            found.append(label + ":" + m.group(0).lower())
    return found


def add_candidate(store, host, source_url, source_onion, anchor, context, heading, section=""):
    host = host.lower()
    text = " ".join((anchor, context, heading, section))
    sig = signals(text)
    is_erotica = bool(re.search(r"erotica|adult|porn", section, re.I))
    if not sig and not is_erotica:
        return
    is_self = source_onion == host or source_url == "existing-inventory"
    kind = "self-title" if section == "self-title" else ("existing-title" if source_url == "existing-inventory" else "link")
    rec = store.setdefault(host, {
        "onion": host, "sources": [], "signals": set(), "anchors": set(),
        "contexts": set(), "headings": set(), "sections": set(),
        "evidence": [], "own_text": set(),
    })
    rec["sources"].append({"url": source_url, "onion": source_onion})
    rec["signals"].update(sig or (["erotica-section"] if is_erotica else []))
    rec["evidence"].append({"anchor": anchor, "context": context, "heading": heading,
                            "section": section, "self": is_self, "kind": kind})
    if is_self:
        rec["own_text"].add(text)
    if anchor:
        rec["anchors"].add(anchor[:180])
    if context:
        rec["contexts"].add(context[:500])
    if heading:
        rec["headings"].add(heading[:120])
    if section:
        rec["sections"].add(section[:120])


def extract_page(source_url, source_onion, text, store):
    title = title_of(text)
    if signals(title):
        add_candidate(store, source_onion, source_url, source_onion, title, title, "", "self-title")
    for m in A_LINK_RE.finditer(text):
        href, raw_anchor = m.groups()
        om = ONION_RE.search(href)
        if not om:
            continue
        host = om.group(1)
        anchor = clean(raw_anchor)[:180]
        context = context_around(text, m.start(), m.end())
        heading = heading_before(text, m.start())
        add_candidate(store, host, source_url, source_onion, anchor, context, heading, heading)


def probe(host):
    label = host.split(".")[0]
    schemes = ["https", "http"] if len(label) == 56 else ["http", "https"]
    attempts = []
    for scheme in schemes:
        result = get_html(f"{scheme}://{host}/", timeout=18, cap=400_000)
        result["scheme"] = scheme
        result["title"] = title_of(result["text"])
        attempts.append(result)
        if result["status"] and result["status"] < 600:
            break
    # Prefer a real response over a connection failure; otherwise keep the
    # first attempt and retain both for audit.
    good = [a for a in attempts if a["status"]]
    best = good[0] if good else attempts[0]
    return {"onion": host, "status": best["status"], "title": best["title"],
            "final_url": best["final_url"], "scheme": best["scheme"],
            "content_type": best.get("content_type", ""), "ms": best["ms"],
            "error": best.get("error"), "attempts": attempts}


def main():
    rows = [json.loads(x) for x in MAIN.read_text(encoding="utf-8").splitlines() if x.strip()]
    by_host = {r["onion"]: r for r in rows}
    store = {}

    # Seed from existing metadata, including services that are currently down.
    for r in rows:
        text = " ".join(str(r.get(k, "")) for k in ("title", "anchor", "heading", "source"))
        if signals(text):
            add_candidate(store, r["onion"], "existing-inventory", r["onion"],
                          r.get("anchor", ""), r.get("title", ""), r.get("heading", ""), "existing")

    # Parse saved Hidden Wiki evidence, especially its Erotica section.
    evidence = BASE / "redteam" / "scratch" / "tor-research" / "hw-onion.html"
    if evidence.exists():
        extract_page("saved:hiddenwiki-erotica", "zqktlwiuavvvqqt4ybvgvi7tyo4hjl5xgfuvpdf6otjiycgwqbym2qad.onion",
                     evidence.read_text(encoding="utf-8", errors="replace"), store)

    # Fetch live onion pages, but only HTML; no image/video requests.
    live = [r for r in rows if r["status"] and r["status"] < 600]
    print(f"adult sweep: {len(live)} live pages, port {PORT}")
    with cf.ThreadPoolExecutor(max_workers=8) as ex:
        futs = {}
        for r in live:
            scheme = r.get("scheme") or ("https" if len(r["onion"].split(".")[0]) == 56 else "http")
            url = f"{scheme}://{r['onion']}/"
            futs[ex.submit(get_html, url, 30, 1_500_000)] = (url, r["onion"])
        for i, f in enumerate(cf.as_completed(futs), 1):
            url, source_onion = futs[f]
            result = f.result()
            if result["text"]:
                extract_page(url, source_onion, result["text"], store)
            if i % 50 == 0:
                print(f"  fetched {i}/{len(live)}; candidates {len(store)}")

    print(f"probing {len(store)} adult candidates")
    final = []
    with cf.ThreadPoolExecutor(max_workers=12) as ex:
        futs = {ex.submit(probe, host): host for host in store}
        for i, f in enumerate(cf.as_completed(futs), 1):
            host = futs[f]
            result = f.result()
            # A newly discovered candidate may not have been in the main
            # inventory's live-page fetch. Add its own title evidence now so
            # directory context cannot override the service's metadata.
            for attempt in result.get("attempts", []):
                if attempt.get("text"):
                    own_title = title_of(attempt["text"])
                    if signals(own_title):
                        add_candidate(store, host, attempt["final_url"], host,
                                      own_title, own_title, "", "self-title")
            rec = store[host]
            # Use the probed title and explicit directory labels first. Do not
            # promote a service from adjacent links or generic page context.
            own_title = result.get("title") or ""
            anchor_text = " ".join(a for a in rec.get("anchors", set())
                                   if not re.search(r"first-child|class=|style=|href=|target=", a, re.I))
            main_meta = by_host.get(host, {})
            main_anchor = " ".join(str(main_meta.get(k, "")) for k in ("title", "anchor"))
            explicit_text = " ".join((own_title, anchor_text, main_anchor))
            explicit_adult = bool(ADULT_CONTEXT_RE.search(explicit_text) or STRONG_RE.search(explicit_text))
            explicit_csam = bool(CSAM_RE.search(explicit_text))
            explicit_ncii = bool(NCII_RE.search(explicit_text))
            explicit_age = bool(AGE_RE.search(explicit_text))
            text = explicit_text if (explicit_adult or explicit_csam or explicit_ncii or explicit_age) else ""
            own_metadata = " ".join((own_title, main_anchor))
            own_metadata_adult = bool(
                ADULT_CONTEXT_RE.search(own_metadata) or STRONG_RE.search(own_metadata)
                or CSAM_RE.search(own_metadata) or NCII_RE.search(own_metadata) or AGE_RE.search(own_metadata))
            own_all = " ".join(rec.get("own_text", set()))
            source_all = " ".join(s["url"] for s in rec["sources"])
            main_text = " ".join(str(main_meta.get(k, "")) for k in ("title", "anchor", "heading", "source"))
            general_platform = bool(re.search(
                r"reddit|twitter|bbc|hiddenwiki|hidden wiki|onionindex|onionlinks|directory|index|search|"
                r"deep web|fresh onions|mytor|darkweb|darkdotweb|searx|one piece|chat|forum|community|latest news|"
                r"software|consultancy|engineers|blog|bibliot|library|ekonomik|"
                r"market|trading|shop|store|seller|deepweb|nsfworld",
                own_all + " " + source_all + " " + main_text, re.I))
            csam = bool(CSAM_RE.search(text))
            ncii = bool(NCII_RE.search(text))
            age = bool(AGE_RE.search(text))
            adult_context = bool(ADULT_CONTEXT_RE.search(text))
            support = bool(re.search(r"paedophiles|help for people|troubled-desire|dunkelfeld", explicit_text, re.I))
            if support:
                content_type = "support-not-adult-content"
                priority = "review"
            elif general_platform and not own_metadata_adult:
                content_type = "adult-related-platform"
                priority = "review"
            elif result["status"] == 0 and not own_metadata_adult and not (explicit_csam or explicit_ncii or explicit_age):
                content_type = "adult-unverified"
                priority = "review"
            elif not text:
                content_type = "adult-unverified"
                priority = "review"
            elif not own_metadata_adult and not (explicit_csam or explicit_ncii or explicit_age):
                content_type = "adult-unverified"
                priority = "review"
            elif csam:
                content_type = "adult-CSAM-signal"
                priority = "high"
            elif ncii:
                content_type = "adult-NCII-signal"
                priority = "high"
            elif age and adult_context:
                content_type = "adult-age-review-signal"
                priority = "high"
            elif age:
                content_type = "adult-age-ambiguous"
                priority = "review"
            else:
                content_type = "adult-general"
                priority = "medium"
            sources = rec["sources"]
            final.append({
                "onion": host, "status": result["status"], "title": result["title"],
                "final_url": result["final_url"], "scheme": result["scheme"],
                "content_type": content_type, "report_priority": priority,
                "age_signal": age, "adult_context": adult_context,
                "classification_evidence": text[:800], "general_platform": general_platform,
                "signals": sorted(rec["signals"]),
                "anchors": sorted(rec["anchors"])[:8],
                "contexts": sorted(rec["contexts"])[:5],
                "headings": sorted(rec["headings"])[:5],
                "sources": sources[:8], "in_main_inventory": host in by_host,
                "probe": result,
            })
            if i % 25 == 0:
                print(f"  probed {i}/{len(store)}")

    final.sort(key=lambda r: (r["report_priority"] != "high", r["status"] == 0,
                              r["content_type"], r["onion"]))
    (OUT / "adult-map.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in final) + "\n", encoding="utf-8")

    lines = ["# Adult onion map — metadata only", "",
             f"{len(final)} adult/adult-related candidates; no images or videos downloaded.", "",
             "Flags are review signals, not legal determinations.", "",
             "| Priority | Type | Status | Onion | Title | Signals |", "|---|---|---|---|---|---|"]
    for r in final:
        lines.append(f"| {r['report_priority']} | {r['content_type']} | {r['status'] or 'DOWN'} | "
                     f"`{r['onion']}` | {clean(r['title'])[:100]} | {', '.join(r['signals'])[:100]} |")
    (OUT / "ADULT_MAP.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    high = [r for r in final if r["report_priority"] == "high"]
    review = [r for r in final if r["report_priority"] in ("high", "review")]
    report = ["# Potential reporting/review candidates — human review required", "",
              f"{len(high)} high-priority and {len(review) - len(high)} additional review signals. No media was downloaded.", "",
              "These are not declarations that illegal content exists. Review the service and, if needed, "
              "report through the appropriate authority/platform. Age terms alone are ambiguous.", "",
              "| Priority | Onion | Status | Title | Signal | Source |", "|---|---|---|---|---|---|"]
    for r in review:
        source = r["sources"][0]["url"] if r["sources"] else ""
        report.append(f"| {r['report_priority']} | `{r['onion']}` | {r['status'] or 'DOWN'} | "
                      f"{clean(r['title'])[:120]} | {r['content_type']} | {clean(source)} |")
    (OUT / "REPORTING_CANDIDATES.md").write_text("\n".join(report) + "\n", encoding="utf-8")

    term_patterns = {
        "cp": re.compile(r"\bcp\b", re.I),
        "petite": re.compile(r"\bpetite\b", re.I),
        "fresh": re.compile(r"\bfresh\b", re.I),
        "kitten": re.compile(r"\bkitten\b", re.I),
    }
    term_lines = ["# Adult-term index", "",
                  "Metadata matches only; a term is not proof of age or illegality.", ""]
    for term, pattern in term_patterns.items():
        matches = []
        for r in final:
            anchors = " ".join(a for a in r.get("anchors", [])
                               if not re.search(r"first-child|class=|style=|href=|target=", a, re.I))
            text = " ".join((r.get("title", ""), r.get("classification_evidence", ""), anchors))
            if pattern.search(text):
                matches.append(r)
        term_lines += [f"## {term}: {len(matches)} candidate records", ""]
        if not matches:
            term_lines += ["No match in the current candidate metadata.", ""]
        else:
            term_lines += ["| Priority | Status | Onion | Title |", "|---|---|---|---|"]
            for r in matches[:20]:
                term_lines.append(f"| {r['report_priority']} | {r['status'] or 'DOWN'} | `{r['onion']}` | {clean(r['title'])[:100]} |")
            term_lines.append("")
    (OUT / "TERM_INDEX.md").write_text("\n".join(term_lines) + "\n", encoding="utf-8")
    print(f"wrote {len(final)} candidates; {len(high)} high-priority; {len(review)} total review signals")


if __name__ == "__main__":
    main()