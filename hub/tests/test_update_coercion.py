"""update_item has to accept the shape a caller holds, not the shape sqlite stores.

RT-COERCE: cookies and headers are sealed on the way in and metadata is stored as
JSON -- the same rule `ackedChunks` already followed. Those three columns were not
in update_item's allowlist at all until RT-PAGE widened it, which turned every
caller's dict from a silent drop into a sqlite binding error
("Error binding parameter 6: type 'dict' is not supported"). The widening was
right and the encoding was missing; these tests pin the encoding.
"""


def _item(tmp_hub, item_id="item-coerce-1"):
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-coerce",
        "items": [{"itemId": item_id, "url": "https://cdn.test/c1.mp4"}],
    })
    assert r.status_code == 200, r.text
    return item_id


def test_dict_cookies_seal_and_unseal_through_update_item(tmp_hub, pair_token):
    """The falsifier: before RT-COERCE this call raised at parameter binding."""
    item_id = _item(tmp_hub)
    tmp_hub.db.update_item(item_id, cookies={"session": "abc", "cf": "1"})
    row = tmp_hub.db.get_item(item_id)
    assert row["cookies"] == {"session": "abc", "cf": "1"}


def test_dict_headers_and_metadata_take_their_own_encoding(tmp_hub, pair_token):
    item_id = _item(tmp_hub, "item-coerce-2")
    tmp_hub.db.update_item(item_id,
                           headers={"User-Agent": "Mozilla/5.0 (Chrome)"},
                           metadata={"title": "trending", "drmCandidate": True})
    raw = tmp_hub.db.conn.execute(
        "SELECT headers, metadata FROM items WHERE itemId=?", (item_id,)
    ).fetchone()
    # metadata is plain JSON in the column; headers is a sealed blob, so the
    # stored text must not read as the plaintext dict.
    assert '"trending"' in raw[1]
    assert "Chrome" not in raw[0]
    row = tmp_hub.db.get_item(item_id)
    assert row["headers"] == {"User-Agent": "Mozilla/5.0 (Chrome)"}
    assert row["metadata"]["drmCandidate"] is True


def test_a_stored_string_passes_through_untouched(tmp_hub, pair_token):
    """A caller holding the stored blob must not be sealed a second time."""
    item_id = _item(tmp_hub, "item-coerce-3")
    tmp_hub.db.update_item(item_id, cookies={"a": "1"})
    stored = tmp_hub.db.conn.execute(
        "SELECT cookies FROM items WHERE itemId=?", (item_id,)
    ).fetchone()[0]
    tmp_hub.db.update_item(item_id, cookies=stored)
    assert tmp_hub.db.get_item(item_id)["cookies"] == {"a": "1"}


def test_an_empty_dict_clears_rather_than_sealing_nothing(tmp_hub, pair_token):
    """{} is 'no cookies', which must read back as nothing, not as a blob."""
    item_id = _item(tmp_hub, "item-coerce-4")
    tmp_hub.db.update_item(item_id, cookies={"a": "1"})
    tmp_hub.db.update_item(item_id, cookies={})
    assert tmp_hub.db.get_item(item_id)["cookies"] in (None, {})
