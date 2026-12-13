#!/usr/bin/env python3
"""Store and refresh onion services in a dedicated SQLite database.

Keeps one record per .onion service (keyed by URL) so "which services are live now"
is a query instead of a whole-file rewrite. Standalone on purpose: it does NOT touch
the hub DB (hub.db) or the scraper dedup store — this is its own onion_services.db
next to the crawler output, matching the shape the crawlers already write:

    {url, status, title, media_count, media_urls, error}

Usage:
    python scripts/onion_services.py seed        # load existing JSON results into the DB
    python scripts/onion_services.py list [--live]   # print services (optionally only live)
    python scripts/onion_services.py refresh [limit]  # re-check via :9050, update in place

The refresh path uses the same Tor SOCKS exit as extract_onion_links.py (127.0.0.1:9050),
so it only reports a service live when the hosted daemon can actually reach it.
"""

import json
import os
import re
import sqlite3
import time
from urllib.parse import urlsplit

DB_PATH = os.path.join(os.path.dirname(__file__), "onion_services.db")

# The Tor SOCKS exit for refresh: a standalone tor daemon / Expert Bundle on 9050.
TOR_PROXY = {
    "http": "socks5h://127.0.0.1:9050",
    "https": "socks5h://127.0.0.1:9050",
}

# Result files the earlier crawlers wrote, folded in by `seed`.
RESULT_FILES = [
    "media_sites_titles.json",
    "onion_media_results.json",
    "all_onion_results.json",
    "darkweb_pug_results.json",
]


def connect(path=DB_PATH):
    """Open (creating if needed) the services DB."""
    con = sqlite3.connect(str(path))
    cur = con.cursor()
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS services (
            url          TEXT PRIMARY KEY,
            status       TEXT,
            title        TEXT,
            media_count  INTEGER,
            media_urls   TEXT,
            error        TEXT,
            last_seen    REAL,
            live         INTEGER
        )
        """
    )
    con.commit()
    return con


def _is_live(status):
    """A service counts as live only when a fetch actually returned it (status == ok).

    connection_error / error mean the circuit did not reach the host, which is weaker
    than "the site is gone", so they are recorded but not marked live.
    """
    return 1 if status == "ok" else 0


def upsert(cur, url, status, title, mc, media_urls, error):
    """Insert or update one service record (by url), keeping last_seen fresh."""
    now = time.time()
    live = _is_live(status)
    exists = cur.execute("SELECT url FROM services WHERE url=?", (url,)).fetchone()
    if exists:
        cur.execute(
            "UPDATE services SET status=?, title=?, media_count=?, media_urls=?, "
            "error=?, last_seen=?, live=? WHERE url=?",
            (status, title, mc, media_urls, error, now, live, url),
        )
    else:
        cur.execute(
            "INSERT INTO services "
            "(url, status, title, media_count, media_urls, error, last_seen, live) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            (url, status, title, mc, media_urls, error, now, live),
        )


def refresh_update(cur, url, status, error, new_live):
    """Update only the reachability fields; keeps title/media history from seed."""
    cur.execute(
        "UPDATE services SET status=?, error=?, last_seen=?, live=? WHERE url=?",
        (status, error, time.time(), new_live, url),
    )


def seed(con, files=RESULT_FILES):
    """Load the existing crawler JSON results into the DB (dedup by url).

    Later files do not overwrite a live record with a dead one: if we already saw a
    URL as ok, a connection_error from another run must not clobber that.
    """
    cur = con.cursor()
    seen = {row[0]: row for row in cur.execute("SELECT url,status,title,media_count,media_urls,error,live FROM services")}
    added = updated = 0
    for name in files:
        path = os.path.join(os.path.dirname(__file__), name)
        if not os.path.exists(path):
            continue
        try:
            data = json.load(open(path))
        except Exception:
            continue
        if not isinstance(data, list):
            continue
        for rec in data:
            if not isinstance(rec, dict):
                continue
            url = (rec.get("url") or "").strip()
            if not url:
                continue
            new_live = _is_live(rec.get("status"))
            old = seen.get(url)
            # Do not downgrade a previously-live record to dead.
            if old and old[6] == 1 and new_live == 0:
                continue
            upsert(cur, url, rec.get("status"), rec.get("title"),
                   rec.get("media_count") or 0, json.dumps(rec.get("media_urls") or []),
                   rec.get("error"))
            if old:
                updated += 1
            else:
                added += 1
            seen[url] = (url, rec.get("status"), rec.get("title"), rec.get("media_count"),
                         json.dumps(rec.get("media_urls") or []), rec.get("error"), new_live)
    con.commit()
    return added, updated


def list_services(con, live_only=False):
    """Yield service rows for printing."""
    cur = con.cursor()
    sql = "SELECT url,status,title,media_count,live FROM services"
    if live_only:
        sql += " WHERE live = 1"
    sql += " ORDER BY media_count DESC"
    return list(cur.execute(sql))


def refresh(con, limit=None):
    """Re-check each service through the Tor exit and update status in place.

    Live is sticky: a previously-live record keeps live=1 even when this check
    times out or errors (onion services flap; one failed dial is not evidence of
    death). The status/error/last_seen fields still record what this check saw,
    and title/media history is never erased. A dead record only becomes live on
    an actually-successful fetch. Returns (checked, now_live).
    """
    import requests  # only needed for refresh
    cur = con.cursor()
    rows = list(cur.execute("SELECT url,status,live FROM services"))
    if limit:
        rows = rows[:limit]
    checked = live_now = 0
    for url, _status, _was_live in rows:
        # M-62: the URL comes from the DB, so the scheme is checked before the
        # dial: a row that drifted to file:/data:/javascript: is refused here.
        scheme = urlsplit(url).scheme.lower()
        if scheme not in ("http", "https"):
            status = "skipped-scheme"
            error = f"scheme {scheme or '(none)'} refused"
            new_live = False
            refresh_update(cur, url, status, error, new_live)
            continue
        try:
            r = requests.get(url, proxies=TOR_PROXY, timeout=30)
            ok = r.status_code < 400
            status = "ok" if ok else f"http-{r.status_code}"
            error = None if ok else f"HTTP {r.status_code}"
        except Exception as e:
            status = "connection_error"
            # M-62: exception strings carry the target URL, query and all.
            error = re.sub(r"\?[^\s]*", "?...", str(e))[:200]
            ok = False
        new_live = bool(_is_live(status)) or bool(_was_live)
        refresh_update(cur, url, status, error, new_live)
        checked += 1
        if new_live:
            live_now += 1
    con.commit()
    return checked, live_now


def main():
    import sys

    verb = (sys.argv[1] if len(sys.argv) > 1 else "list")
    con = connect(DB_PATH)
    if verb == "seed":
        added, updated = seed(con)
        print(f"seeded: {added} new, {updated} updated -> {DB_PATH}")
    elif verb == "list":
        live_only = "--live" in sys.argv
        rows = list_services(con, live_only=live_only)
        print(f"{len(rows)} services{' (live only)' if live_only else ''}:")
        for url, _status, title, mc, live in rows[:200]:
            flag = "LIVE" if live else "dead"
            print(f"[{flag}] {mc:>4}  {(title or '')[:60]}  {url}")
    elif verb == "refresh":
        limit = None
        for arg in sys.argv[2:]:
            if arg.isdigit():
                limit = int(arg)
        checked, live_now = refresh(con, limit=limit)
        print(f"refreshed {checked} services, {live_now} reachable now")
    else:
        print("verbs: seed | list [--live] | refresh [limit]")


if __name__ == "__main__":
    main()
