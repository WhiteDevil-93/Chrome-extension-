"""RT-PAGES: the hub has always known which tab each payload came from; nothing
said it out loud.

Measured 2026-12-16 on the live table: **560 of 636 rows carry a `pageUrl`** (88 %),
spread over **316 distinct pages**, and `presentedAt` is set on **1**. So the page
is the only per-tab fact the hub holds, and the closest surface — `hosts`, which
prints `failed cdn.gff.network x51` — groups by CDN instead, which is exactly the
wrong grain: one host serves thirty tabs, so 51 failures cannot be read as "one
bad page" or "fifty scattered ones" without this view.

`hub pages` answers the operator's question in one line per tab: how many
payloads the page produced, how many finished, how many died, how many bytes, and
it collapses rows with no page URL into one visible bucket instead of dropping
them.
"""

from __future__ import annotations

from hub import cli

PAGE_A = "https://justthegays.tv/p6921/trending-recent"
PAGE_B = "https://justthegays.tv/playlists/1126-249/watch/a-slug-7lml9"


def _enqueue(tmp_hub, item_id, **fields):
    item = {"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}
    item.update(fields)
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    return item_id


# ---------------------------------------------------------------- controls first


def test_control_an_empty_table_has_no_pages(tmp_hub):
    rollup = tmp_hub.db.page_rollup()
    assert rollup["pages"] == [], rollup
    assert rollup["totalPages"] == 0, rollup


def test_control_the_route_answers_and_carries_the_shape(tmp_hub):
    body = tmp_hub.client.get("/pages").json()
    assert set(body) == {"pages", "totalPages"}, body
    assert tmp_hub.client.get("/pages?limit=abc").status_code == 400


# ------------------------------------------------------------------ the rollup


def test_payloads_group_by_the_page_they_came_from(tmp_hub):
    _enqueue(tmp_hub, "pages-a1", pageUrl=PAGE_A)
    _enqueue(tmp_hub, "pages-a2", pageUrl=PAGE_A)
    _enqueue(tmp_hub, "pages-b1", pageUrl=PAGE_B)
    tmp_hub.db.update_item("pages-a1", status="complete", bytesDone=1000)
    tmp_hub.db.update_item("pages-a2", status="expired", bytesDone=500)
    tmp_hub.db.update_item("pages-b1", status="complete", bytesDone=7)
    rollup = tmp_hub.db.page_rollup()
    assert rollup["totalPages"] == 2, rollup
    top = rollup["pages"][0]
    assert top["page"] == PAGE_A, top
    assert (top["payloads"], top["completed"], top["dead"]) == (3 - 1, 1, 1), top
    assert top["bytes"] == 1500, top
    second = rollup["pages"][1]
    assert second["page"] == PAGE_B and second["payloads"] == 1, rollup


def test_rows_without_a_page_are_a_bucket_not_a_vanishing_act(tmp_hub):
    """633 live rows, 557 with a page: the other 76 have to show up somewhere."""
    _enqueue(tmp_hub, "pages-nourl")
    tmp_hub.db.update_item("pages-nourl", status="failed", bytesDone=42)
    rollup = tmp_hub.db.page_rollup()
    assert [p["page"] for p in rollup["pages"]] == ["(no page)"], rollup
    assert rollup["pages"][0]["dead"] == 1, rollup


def test_the_limit_caps_the_rows_and_reports_the_total(tmp_hub):
    for index in range(5):
        _enqueue(tmp_hub, f"pages-many-{index}", pageUrl=f"{PAGE_A}?i={index}")
    narrow = tmp_hub.db.page_rollup(limit=2)
    assert len(narrow["pages"]) == 2, narrow
    assert narrow["totalPages"] == 5, narrow


# --------------------------------------------------------------- the verb itself


def test_the_verb_prints_one_line_per_page_and_says_what_it_hid(tmp_hub):
    for index in range(3):
        _enqueue(tmp_hub, f"pages-verb-{index}", pageUrl=f"{PAGE_A}?i={index}")
    out = []
    code = cli.run(["pages", "2"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    joined = "\n".join(out)
    assert "payload(s)" in joined, joined
    assert "1 more page(s) behind this limit" in joined, joined


def test_the_verb_says_so_when_no_row_has_a_page(tmp_hub):
    out = []
    code = cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert "nothing carries a page URL" in "\n".join(out), out


def test_the_verb_is_a_real_verb(tmp_hub):
    """Guard on the guard: a verb missing from VERBS fails with 'unknown verb'
    and every test above would still pass against the route alone."""
    out = []
    code = cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code != cli.EXIT_BAD_ARGS, out
    assert "unknown verb" not in "\n".join(out), out


def test_a_page_url_is_trimmed_from_the_left_so_the_slug_survives():
    """The identifying part of this corpus's page URLs is the slug at the END;
    trimming the right hand side would leave thirty identical prefixes."""
    long_url = "https://justthegays.tv/playlists/1126-249/watch/" + "x" * 80 + "-7lml9"
    short = cli._short_page(long_url, width=40)
    assert short.startswith("..."), short
    assert short.endswith("-7lml9"), short
    assert len(short) == 40, short
    assert cli._short_page(PAGE_B, width=200) == PAGE_B



# ------------------------------------------------------- RT-PAGES-DEAD split


def test_an_abort_is_counted_separately_from_a_loss(tmp_hub):
    """cancelled is the operator pressing stop, not the site refusing."""
    _enqueue(tmp_hub, "pages-dead-1", pageUrl=PAGE_A)
    _enqueue(tmp_hub, "pages-dead-2", pageUrl=PAGE_A)
    _enqueue(tmp_hub, "pages-dead-3", pageUrl=PAGE_A)
    tmp_hub.db.update_item("pages-dead-1", status="complete", bytesDone=9)
    tmp_hub.db.update_item("pages-dead-2", status="cancelled")
    tmp_hub.db.update_item("pages-dead-3", status="cancelled")
    top = tmp_hub.db.page_rollup()["pages"][0]
    assert (top["payloads"], top["completed"], top["dead"]) == (3, 1, 0), top
    assert top["cancelled"] == 2, top


def test_the_rollup_reports_both_numbers_even_when_both_are_zero(tmp_hub):
    """A field that disappears when empty is a field the caller cannot read."""
    _enqueue(tmp_hub, "pages-dead-live", pageUrl=PAGE_B)
    tmp_hub.db.update_item("pages-dead-live", status="downloading", bytesDone=5)
    top = tmp_hub.db.page_rollup()["pages"][0]
    assert top["dead"] == 0 and top["cancelled"] == 0, top


def test_the_verb_says_stopped_only_when_something_was_stopped(tmp_hub):
    """One hub with an abort prints it; one without must not inherit the word."""
    _enqueue(tmp_hub, "pages-stopped", pageUrl=PAGE_A)
    tmp_hub.db.update_item("pages-stopped", status="cancelled")
    out = []
    code = cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    assert "stopped" in "\n".join(out), out

    clean = cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                    token=tmp_hub.config["token"], out=[].append)
    assert clean == cli.EXIT_OK
    tmp_hub.db.update_item("pages-stopped", status="failed")
    quiet = []
    code = cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=quiet.append)
    assert code == cli.EXIT_OK, quiet
    assert "stopped" not in "\n".join(quiet), quiet


# ------------------------------------------------- RT-PAGESBAD ordering


def _seed_two_pages(tmp_hub):
    """PAGE_A is the bigger scrape; PAGE_B is the one that actually hurt."""
    for index in range(4):
        _enqueue(tmp_hub, f"ord-a{index}", pageUrl=PAGE_A)
    tmp_hub.db.update_item("ord-a0", status="complete", bytesDone=100)
    tmp_hub.db.update_item("ord-a1", status="complete", bytesDone=100)
    tmp_hub.db.update_item("ord-a2", status="complete", bytesDone=100)
    tmp_hub.db.update_item("ord-a3", status="failed", bytesDone=0)
    for index in range(2):
        _enqueue(tmp_hub, f"ord-b{index}", pageUrl=PAGE_B)
    tmp_hub.db.update_item("ord-b0", status="expired")
    tmp_hub.db.update_item("ord-b1", status="failed")


def test_control_the_default_order_is_still_biggest_scrape_first(tmp_hub):
    _seed_two_pages(tmp_hub)
    pages = tmp_hub.db.page_rollup()["pages"]
    assert [page["page"] for page in pages] == [PAGE_A, PAGE_B], pages


def test_order_dead_puts_the_worst_tab_first(tmp_hub):
    """Two losses on a small tab beats three completions on a big one."""
    _seed_two_pages(tmp_hub)
    pages = tmp_hub.db.page_rollup(order="dead")["pages"]
    assert [page["page"] for page in pages] == [PAGE_B, PAGE_A], pages
    assert pages[0]["dead"] == 2, pages


def test_the_route_carries_the_order(tmp_hub):
    _seed_two_pages(tmp_hub)
    body = tmp_hub.client.get("/pages?order=dead").json()
    assert body["pages"][0]["page"] == PAGE_B, body
    default = tmp_hub.client.get("/pages").json()
    assert default["pages"][0]["page"] == PAGE_A, default


def test_an_unknown_order_falls_back_rather_than_lying(tmp_hub):
    """The word arrives from a query string, so a typo must not reorder things."""
    _seed_two_pages(tmp_hub)
    pages = tmp_hub.db.page_rollup(order="sideways")["pages"]
    assert [page["page"] for page in pages] == [PAGE_A, PAGE_B], pages


def test_the_verb_says_which_order_it_used(tmp_hub):
    _seed_two_pages(tmp_hub)
    quiet = []
    assert cli.run(["pages"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=quiet.append) == cli.EXIT_OK
    assert "worst first" not in "\n".join(quiet), quiet

    loud = []
    assert cli.run(["pages", "worst"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"],
                   out=loud.append) == cli.EXIT_OK
    joined = "\n".join(loud)
    assert "worst first" in joined, joined
    # The worst tab still has to be the line the operator reads first.
    assert joined.index("worst first") < joined.index(PAGE_B.rsplit("/", 1)[-1]), joined
