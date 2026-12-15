"""RT-SCAR: a complete row was still being labelled with an old failure.

Measured on the live hub 2026-12-16, straight from hub.db — 35 of 430 `complete`
rows carry an errorClass right now:

    complete  bad-request    http-416                    n=31  (bytes 108,930,974)
    complete  engine-missing no widepipe engine config…  n=3   (bytes 1,006,968,099)
    complete  hub-offline    interrupted: hub stopped     n=1

The code is already right — `jobs.complete_item` has passed `errorClass=None,
errorCode=None` since 2026-12-14, and every scarred row's `updated_at` is that same
day, so no completion since has left a scar. The residue is permanent because
nothing rewrites a finished row (`retention_days 0` here), and it reached the
surfaces: `hub tail` and the console row printed the stale pair, so a green row read
"no widepipe engine configured for video/*" and one row claimed to be complete AND
interrupted at once — which is not a fact the hub can hold, only a column nobody
cleaned.

Deleting the residue would destroy the only trace those rows have — most predate the
`attempts` table, so the scar is the whole history — so the reading rule changes
instead: the error pair explains a STATUS, and a finished row's history belongs to
`hub attempts`. The database keeps the scar; the surfaces stop quoting it as a
verdict.
"""

from hub import cli


# ---------------------------------------------------------------- controls first


def test_control_a_failed_row_still_says_why():
    row = {"status": "failed", "errorClass": "hub-offline", "errorCode": "http-410"}
    assert cli._row_error(row) == "hub-offline/http-410"


def test_control_a_row_with_no_error_says_nothing():
    assert cli._row_error({"status": "downloading"}) == ""
    assert cli._row_error({"status": "queued", "errorClass": None,
                           "errorCode": None}) == ""


def test_an_expired_row_keeps_its_reason():
    """`expired` is a status the error explains — the class IS the reason the link
    is gone — so the gate must be `complete`, not "anything but failed"."""
    assert cli._row_error({"status": "expired", "errorClass": "expired-url",
                           "errorCode": "http-410"}) == "expired-url/http-410"


# ---------------------------------------------------------------------- the rule


def test_a_complete_row_drops_the_scar():
    """All three live shapes: the 416 that completed the resume, the engine that
    went missing on an earlier try, and the boot reclaim that terminalised a row
    the retry then finished."""
    assert cli._row_error({"status": "complete", "errorClass": "bad-request",
                           "errorCode": "http-416"}) == ""
    assert cli._row_error({"status": "complete", "errorClass": "engine-missing",
                           "errorCode": "no widepipe engine configured"}) == ""
    assert cli._row_error({"status": "complete", "errorClass": "hub-offline",
                           "errorCode": "interrupted: hub stopped"}) == ""


def test_a_missing_half_is_a_dash_not_the_word_none():
    """The tail used to gate on errorClass and print `None` when the code was
    absent; the replay card already used a dash. One dialect now, and it is the
    card's: `hub-offline/-` is a hole, `hub-offline/None` is a bug report."""
    assert cli._row_error({"status": "failed", "errorClass": "hub-offline"}) == "hub-offline/-"
    assert cli._row_error({"status": "failed", "errorCode": "http-410"}) == "-/http-410"


def test_a_cancelled_row_still_shows_the_error_that_preceded_it():
    """cancel_item clears the .part and the acks but not the error fields, and a
    cancelled row's error is the context for why it was cancelled from the queue."""
    assert cli._row_error({"status": "cancelled", "errorClass": "engine-missing",
                           "errorCode": "no widepipe engine"}) == "engine-missing/no widepipe engine"


# --------------------------------------------------------------- the tail renders


def _tail_lines(tmp_hub):
    out = []
    code = cli.run(["tail"], base=f"http://127.0.0.1:{tmp_hub.port}",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    return out


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    return item_id


def test_tail_prints_the_pair_for_a_failed_row_and_not_for_a_complete_one(tmp_hub):
    """Both sides in one table read, which is how the operator sees it: the scar
    must vanish from the green row without vanishing from the red one beside it."""
    _enqueue(tmp_hub, "scar-complete")
    tmp_hub.db.update_item("scar-complete", status="complete",
                           errorClass="engine-missing",
                           errorCode="no widepipe engine configured for video/*")
    _enqueue(tmp_hub, "scar-failed")
    tmp_hub.db.update_item("scar-failed", status="failed",
                           errorClass="engine-missing",
                           errorCode="no widepipe engine configured for video/*")
    lines = _tail_lines(tmp_hub)
    done = next(line for line in lines if "scar-complete" in line)
    bad = next(line for line in lines if "scar-failed" in line)
    assert "complete" in done and "engine-missing" not in done, done
    assert "failed" in bad and "engine-missing/" in bad, bad
