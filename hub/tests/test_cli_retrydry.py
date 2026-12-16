"""RT-RETRYDRY: the retry sweep could only spend what it named, and it names up to 1000.

`hub retry --failed` was built for the sweep the verb's own measurement named — 148 dead
rows, 79 of them hub-offline — and it has no preview. `hub names` grew one before its
`fix` because renaming files deserves a look first, but retry is the bigger write: it
re-arms rows the worker pool then picks up immediately, so a sweep that was wrong is not
a wrong print, it is N downloads of URLs that may all still be 410. The console already
models the ask-first shape (`Retry these N` names the count before the click); the
terminal had the verb and not the question.

Shape: one word — `preview` (or `dry`), in any position — that resolves ids exactly as
the write does (fragments included), prints the same population with the error class that
decides whether a row is worth presenting again, and POSTs nothing.

Control rule: the WRITE is proven to re-arm the same population the preview counts, in
the same call, or the preview's number is a claim about a row the verb never touches.
The word must also be proven to be a word — an unpicked-up keyword here silently becomes
an itemId the hub reports as `missing`, which looks like an answer.
"""

import pytest

from hub import cli


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _enqueue(tmp_hub, item_id, *, status="failed", error_class="hub-offline",
             bytes_done=None, bytes_total=None):
    tmp_hub.app.state.worker_stop.set()
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    fields = {"status": status, "errorClass": error_class, "errorCode": "sweep"}
    if bytes_done is not None:
        fields["bytesDone"] = bytes_done
    if bytes_total is not None:
        fields["bytesTotal"] = bytes_total
    tmp_hub.db.update_item(item_id, **fields)


def _status(tmp_hub, item_id):
    return tmp_hub.db.get_item(item_id)["status"]


def _run(tmp_hub, hub_base, *argv):
    lines = []
    code = cli.run(list(argv), base=hub_base, token=tmp_hub.config["token"],
                   out=lines.append)
    return code, [line for line in lines if line]


# ---------------------------------------------------------------- control


def test_control_the_write_rearms_the_population_preview_counts(tmp_hub, hub_base):
    """Preview first, then the write, in one test: same two rows, and only the
    second call may mutate. If the write stops re-arming, the preview's number is
    describing nothing."""
    _enqueue(tmp_hub, "dry-a")
    _enqueue(tmp_hub, "dry-b")
    _enqueue(tmp_hub, "dry-done", status="complete", error_class=None)

    code, lines = _run(tmp_hub, hub_base, "retry", "--failed", "preview")
    assert code == cli.EXIT_OK, lines
    assert "would re-arm 2 row(s):" in " ".join(lines), lines
    assert _status(tmp_hub, "dry-a") == "failed", lines

    code, lines = _run(tmp_hub, hub_base, "retry", "--failed")
    assert code == cli.EXIT_OK, lines
    assert "retried 2 row(s)" in " ".join(lines), lines
    assert _status(tmp_hub, "dry-a") == "queued", lines
    assert _status(tmp_hub, "dry-b") == "queued", lines
    assert _status(tmp_hub, "dry-done") == "complete", lines


# ------------------------------------------------------------------- preview


def test_preview_names_the_error_class_and_spends_nothing(tmp_hub, hub_base):
    """The class is the whole point of the preview: hub-offline is worth presenting
    again, not-found is not, and the operator decides that from this screen."""
    _enqueue(tmp_hub, "dry-off", error_class="hub-offline",
             bytes_done=2_000_000, bytes_total=2_000_000)
    _enqueue(tmp_hub, "dry-wall", error_class="auth-wall")
    code, lines = _run(tmp_hub, hub_base, "retry", "--failed", "preview")
    assert code == cli.EXIT_OK, lines
    text = " ".join(lines)
    assert "hub-offline/sweep" in text, lines
    assert "auth-wall/sweep" in text, lines
    # The CLI's byte helper is binary (2_000_000 renders 1.9 MB), which is what
    # `hub tail` prints for the same row — pinned here rather than changed, because
    # moving it would move every tail line the operator already reads.
    assert "1.9 MB/1.9 MB" in text, lines
    assert "nothing was re-armed" in text, lines
    assert "missing" not in text, lines      # the word never became an itemId
    assert _status(tmp_hub, "dry-off") == "failed", lines
    assert _status(tmp_hub, "dry-wall") == "failed", lines


def test_a_named_fragment_previews_the_row_it_points_at(tmp_hub, hub_base):
    """RT-FINDID and RT-RETRYDRY meet: a fragment resolves before the count, so the
    preview is of the row the operator meant, not of a name the hub never had."""
    _enqueue(tmp_hub, "item-dry01")
    code, lines = _run(tmp_hub, hub_base, "retry", "dry01", "preview")
    assert code == cli.EXIT_OK, lines
    assert lines[0] == "resolved: dry01 -> item-dry01", lines
    assert "would re-arm 1 row(s):" in " ".join(lines), lines
    assert _status(tmp_hub, "item-dry01") == "failed", lines


def test_dry_is_the_same_word(tmp_hub, hub_base):
    _enqueue(tmp_hub, "dry-a")
    code, lines = _run(tmp_hub, hub_base, "retry", "--failed", "dry")
    assert code == cli.EXIT_OK, lines
    assert "would re-arm 1 row(s):" in " ".join(lines), lines


def test_preview_of_an_empty_class_says_nothing_to_rearm(tmp_hub, hub_base):
    """No rows of that status means no POST either, and the old sentence is the
    right one — a preview invents nothing to show."""
    _enqueue(tmp_hub, "dry-a", status="failed", error_class="hub-offline")
    code, lines = _run(tmp_hub, hub_base, "retry", "--expired", "preview")
    assert code == cli.EXIT_OK, lines
    assert "nothing to re-arm (expired)" in " ".join(lines), lines


def test_the_preview_honours_the_same_ceiling_as_the_write(tmp_hub, hub_base):
    """The cap is not just a write-side mercy: a preview of 500 rows that would only
    re-arm 2 says so, or the count is a promise the command cannot keep."""
    for index in range(3):
        _enqueue(tmp_hub, f"dry-cap-{index}")
    lines = []
    code = cli.verb_retry(f"http://127.0.0.1:{tmp_hub.port}",
                          tmp_hub.config["token"], lines.append,
                          [], ["failed"], cap=2, preview=True)
    assert code == cli.EXIT_OK, lines
    text = " ".join(lines)
    assert "would re-arm 2 row(s):" in text, lines
    assert "capped at 2 row(s)" in text, lines
