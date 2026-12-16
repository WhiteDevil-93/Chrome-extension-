"""/api/jobs is a whitelist, so the console renders from that route's answer and
not from the schema.

RT-API: the route pill (`route`), its hover (`request`), the RT-PAGE detail line
(`pageUrl`) and the RT-CLONE hop (`proxy`) are all read off a /api/jobs row, and
none of the four were in that route's field list. Three committed slices shipped
UI the live hub could not fill while the jest suites stayed green on rows the
test itself invented -- the same trap as M-116's headers column, on the read
side. These tests pin the console's readers against the route's answer, so the
next field the console reads has to be answered here or named in the exception
list with a reason.
"""

import json
import re
from pathlib import Path

CONSOLE_JS = Path(__file__).resolve().parent.parent / "hub" / "ui" / "console.js"

# The four fields RT-ROUTE / RT-STAMP / RT-PAGE / RT-CLONE read from the row,
# plus RT-GENMARK's lineage column.
READ_FIELDS = ("route", "request", "proxy", "pageUrl", "parentItem")

# Columns the console reads off a row that /api/jobs deliberately does not send,
# each with the reason. An entry here is a decision, not a pass.
NOT_SENT = {
    # The cookie jar and the header dict arrive sealed/JSON-encoded on the lean
    # path (RT-JOBS: decoding them cost 0.80 s per call at 742 rows) and the
    # console shows neither -- the pill's hover carries the effective request.
    "cookies": "sealed blob, never decoded on the lean path",
    "headers": "input headers, sealed; the console shows `request` instead",
    "metadata": "the scraped record, never rendered; it would dominate the poll",
    "urls": "the rendition list, only meaningful to a picker",
    "partPath": "the .part path, only meaningful to the worker",
    "checksum": "verified by the hub, not displayed",
    "referer": "the page identity reaches the console as `pageUrl`",
    "ackedChunks": "widepipe bookkeeping",
    "created_at": "sent renamed as createdAt",
    "updated_at": "sent renamed as updatedAt",
}


def _enqueue_one(tmp_hub, **item):
    payload = {"itemId": item.get("itemId", "item-fields-1"),
               "url": item.get("url", "https://cdn.test/f1.mp4")}
    payload.update({k: v for k, v in item.items() if k not in ("itemId", "url")})
    r = tmp_hub.client.post("/enqueue", json={"jobId": "job-fields", "items": [payload]})
    assert r.status_code == 200, r.text
    return payload["itemId"]


def test_api_jobs_answers_the_fields_the_console_reads(tmp_hub, pair_token):
    """Positive control first: the enqueue carries proxy + pageUrl, the stamps
    are written through the same db the route reads, and the row answers them."""
    item_id = _enqueue_one(
        tmp_hub,
        proxy="127.0.0.1:9055",
        pageUrl="https://justthegays.tv/p6921/trending-recent",
    )
    tmp_hub.db.update_item(item_id, route="socks5h://127.0.0.1:9150")
    tmp_hub.db.stamp_request(item_id, {"User-Agent": "Mozilla/5.0 (Chrome)",
                                       "Cookie": "session=abc"})
    row = next(r for r in tmp_hub.client.get("/api/jobs").json() if r["itemId"] == item_id)
    for key in READ_FIELDS:
        assert key in row, f"/api/jobs dropped {key!r}: the console renders nothing for it"
    assert row["proxy"] == "127.0.0.1:9055"
    assert row["pageUrl"] == "https://justthegays.tv/p6921/trending-recent"
    assert row["route"] == "socks5h://127.0.0.1:9150"
    # lean path: the stamp arrives as the stored JSON string and the console parses it.
    assert "Chrome" in row["request"]
    # The falsifier for RT-STAMP's credential rule, checked over the wire.
    assert "session=abc" not in row["request"]


def test_fields_that_never_stamped_answer_null_not_missing(tmp_hub, pair_token):
    """NULL is "this hub never recorded it", which is not the same claim as a
    value; the console turns absence into no pill, so the key must be present."""
    item_id = _enqueue_one(tmp_hub, itemId="item-fields-2")
    row = next(r for r in tmp_hub.client.get("/api/jobs").json() if r["itemId"] == item_id)
    for key in READ_FIELDS:
        assert key in row
        assert row[key] is None


def test_console_reads_no_row_field_the_route_does_not_answer(tmp_hub, pair_token):
    """The audit that would have caught all four drops at once.

    Every items column the console mentions as `job.<column>` must be answered
    by /api/jobs or appear in NOT_SENT with a reason. A new column that nobody
    answers fails here instead of shipping an empty UI.
    """
    item_id = _enqueue_one(tmp_hub, itemId="item-fields-3")
    row = next(r for r in tmp_hub.client.get("/api/jobs").json() if r["itemId"] == item_id)
    columns = {r[1] for r in tmp_hub.db.conn.execute("PRAGMA table_info(items)").fetchall()}
    source = CONSOLE_JS.read_text(encoding="utf-8")
    reads = set(re.findall(r"\bjob\.([A-Za-z_][A-Za-z0-9_]*)", source))
    unanswerd = sorted(reads for reads in reads
                       if reads in columns and reads not in row and reads not in NOT_SENT)
    assert not unanswerd, f"console reads job.{unanswerd} but /api/jobs answers neither"
    # And the exception list must not drift into a graveyard.
    stale = sorted(name for name in NOT_SENT if name not in columns)
    assert not stale, f"NOT_SENT names columns that no longer exist: {stale}"
