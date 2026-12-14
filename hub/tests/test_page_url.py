"""RT-PAGE — the page URL survives the enqueue, and the allowlist covers the schema.

Two facts here. ItemInput carried pageUrl, the plan path carried it, and
widepipe's dead-link refresh reads it, but items had no pageUrl column, so it
was dropped at the INSERT and every worker that re-read its row saw None.
Measured on the live hub 2026-12-14: 75 of 536 expired (http-410) rows carry no
referer at all, so those dead links had no recorded route back to a page that
could re-mint them.

The second fact is the shape that caused it: update_item silently drops every
field name outside a hard-coded set, so no caller can tell a write from a
no-op. The set is checked against the schema here rather than trusted.
"""

import re

import pytest


def _enqueue(tmp_hub, item_id, url, **fields):
    tmp_hub.app.state.worker_stop.set()
    item = {"itemId": item_id, "url": url}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}", "items": [item],
        "downloadRoot": "Downloads", "source": "extension"})
    assert response.status_code == 200, response.text


def test_v18_adds_the_page_column(tmp_hub):
    cols = {row[1] for row in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert "pageUrl" in cols


def test_the_page_url_survives_enqueue_and_a_row_reread(tmp_hub, pair_token):
    """Control first: the row exists and carries the page. Then the claim: a
    worker reading the row back from the database -- not the payload dict --
    still finds it."""
    _enqueue(tmp_hub, "page-1", "https://cdn.test/v.mp4",
             pageUrl="https://site.test/watch/9",
             referer="https://site.test/watch/9")
    row = tmp_hub.db.get_item("page-1")
    assert row["pageUrl"] == "https://site.test/watch/9"
    # Absent stays absent: a NULL page is a fact about the sender, not a bug.
    _enqueue(tmp_hub, "page-2", "https://cdn.test/w.mp4")
    assert tmp_hub.db.get_item("page-2")["pageUrl"] is None


def test_page_url_is_writable_after_insert(tmp_hub, pair_token):
    """update_item's allowlist is deny-by-default, so a column that is not in
    it cannot be corrected or backfilled later -- which is how `lane`, `proxy`
    and the blob columns each lost their write-backs."""
    _enqueue(tmp_hub, "page-3", "https://cdn.test/x.mp4")
    tmp_hub.db.update_item("page-3", pageUrl="https://site.test/p/3",
                           referer="https://site.test/ref")
    row = tmp_hub.db.get_item("page-3")
    assert row["pageUrl"] == "https://site.test/p/3"
    assert row["referer"] == "https://site.test/ref"


def _allowed_names():
    from pathlib import Path

    src = (Path(__file__).resolve().parents[1] / "hub" / "db.py").read_text(
        encoding="utf-8")
    body = re.search(r"def update_item\(.*?allowed = \{(.*?)\}", src, re.S)
    assert body, "update_item's allowed set moved; this test must move with it"
    stripped = re.sub(r"#.*", "", body.group(1))
    return set(re.findall(r'"([A-Za-z_][A-Za-z0-9_]*)"', stripped))


@pytest.mark.parametrize("column", [
    "referer", "pageUrl", "cookies", "headers", "metadata",
    "lane", "proxy", "route", "request", "checksum", "output",
])
def test_every_writable_column_is_in_the_allowlist(tmp_hub, column):
    """The recurrence preventer: a column that exists and is not in the set is
    write-only, and nothing says so at runtime."""
    cols = {row[1] for row in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert column in cols, f"{column} is not a column -- update the test"
    assert column in _allowed_names(), f"update_item would silently drop {column}"


def test_the_allowlist_has_no_names_without_a_column(tmp_hub):
    """The other direction: a typo in the set looks like a permission and buys
    nothing, so it rots silently in the other direction."""
    cols = {row[1] for row in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    orphans = sorted(_allowed_names() - cols)
    assert not orphans, f"allowed but not a column: {orphans}"
