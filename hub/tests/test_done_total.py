"""RT-DONETOTAL: a chunked origin that ignores Range never declares a size.

Asked directly on 2026-12-16, two live `cdn.gff.network/p/...` links (the host
that carries this library) answered:

    status=200  Content-Length=None  Transfer-Encoding=chunked
    with Range: bytes=0-1023  ->  status=200, Content-Length=None, Content-Range=None

The origin does not merely omit Content-Length, it ignores the Range request
outright, so RT-RANGE0's open `Range: bytes=0-` cannot manufacture a denominator
here and the `/?` that `hub tail` prints (RT-TAILTOTAL) would have stayed
unresolved on a COMPLETED file — a finished pull looking permanently
half-answered. It is also the honest explanation for the live census: 5 of 485
single-stream rows ever carried a total, and this is why.

A finished pull's denominator IS its size: the bytes are on disk, hashed, and
about to become the file. `jobs.complete_item` now stamps it when the row has
none. Declared totals are left exactly as the sender said them, and a zero-byte
completion is not stamped, because a `0 B` denominator would be a number nobody
pulled.
"""


def _arrive(tmp_hub, item_id, *, total_bytes, disk_bytes):
    """Enqueue one item, put the bytes on disk, and mark the row in flight."""
    item = {"itemId": item_id, "url": f"https://cdn.gff.network/p/{item_id}"}
    if total_bytes is not None:
        item["totalBytes"] = total_bytes
    response = tmp_hub.client.post("/enqueue", json={"jobId": f"job-{item_id}",
                                                     "items": [item]})
    assert response.status_code == 200, response.text
    jobs = tmp_hub.app.state.jobs
    row = tmp_hub.db.get_item(item_id)
    part = tmp_hub.disk.part_path(row["finalName"], jobs.item_subdir(row))
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"x" * disk_bytes)
    tmp_hub.db.update_item(item_id, bytesDone=disk_bytes, status="downloading")
    return item_id


def test_control_a_declared_total_is_left_exactly_as_the_sender_said(tmp_hub):
    """The fix must not touch rows that already know their size."""
    item_id = _arrive(tmp_hub, "chunk-declared", total_bytes=4096, disk_bytes=4096)
    assert tmp_hub.db.get_item(item_id)["bytesTotal"] == 4096
    tmp_hub.app.state.jobs.complete_item(item_id)
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "complete", row
    assert row["bytesTotal"] == 4096, row
    assert row["checksum"] and row["checksum"].startswith("sha256:"), row


def test_completion_stamps_the_size_a_chunked_origin_never_declared(tmp_hub):
    item_id = _arrive(tmp_hub, "chunk-unknown", total_bytes=None, disk_bytes=4096)
    assert tmp_hub.db.get_item(item_id)["bytesTotal"] is None
    tmp_hub.app.state.jobs.complete_item(item_id)
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "complete", row
    assert row["bytesTotal"] == 4096, row
    assert row["bytesDone"] == 4096, row


def test_the_stamp_reaches_the_surface_that_printed_the_question_mark(tmp_hub):
    """The whole point: `hub tail` and the card stop reading 4.0 KB/?."""
    from hub import cli
    item_id = _arrive(tmp_hub, "chunk-surface", total_bytes=None, disk_bytes=4096)
    tmp_hub.app.state.jobs.complete_item(item_id)
    row = tmp_hub.db.get_item(item_id)
    assert cli._size_column(row["bytesDone"], row["bytesTotal"]) == "4.0 KB/4.0 KB", row


def test_a_zero_byte_completion_is_not_stamped(tmp_hub):
    """No pull, no number: a 0 B denominator would be invented, not measured."""
    item_id = _arrive(tmp_hub, "chunk-empty", total_bytes=None, disk_bytes=0)
    tmp_hub.app.state.jobs.complete_item(item_id)
    row = tmp_hub.db.get_item(item_id)
    assert row["status"] == "complete", row
    assert row["bytesDone"] == 0, row
    assert row["bytesTotal"] is None, row
