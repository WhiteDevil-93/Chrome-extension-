"""RT-NAMEFIX: the repair behind the audit, and it moves the row with the file.

`audit_names` reported 61 completed files with no extension (71.3 MB; 48 sniffable,
13 not) — real MP4/MKV bytes Windows cannot open by name and a dedupe pass cannot
type. `sniff_container` stopped the leak at rename time on 2026-12-14 but never
repaired the residue, so the repair had to be explicit and it had to be safe:

• the file and the row move together — `finalName` is what `final_path()` resolves,
  so renaming one without the other manufactures a missing-file miss;
• never overwrite — a name already taken means a different file got there first;
• never invent — an unsniffable file keeps its name rather than guessing `.mp4`;
• every move journalled, because a repair nobody can look back up is a hazard.

`preview` runs the same decision path as `fix` (one function, `repair_name`, with a
`dry_run` flag), so a preview cannot promise a move the repair then refuses — the
drift `_http_error` (lane2_direct.py:45-56) exists to prevent.
"""

from __future__ import annotations

import json

from hub import cli
from hub.jobs import NAMES_REPAIR_JOURNAL

MP4_HEAD = b"\x00\x00\x00 ftypisom" + b"\x00" * 24
UNKNOWN_HEAD = b"<?php echo 1; ?>" + b"\x00" * 16


def _enqueue(tmp_hub, item_id, **fields):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4",
                   **({"proxy": fields.pop("proxy")} if "proxy" in fields else {})}]})
    assert response.status_code == 200, response.text
    if fields:
        tmp_hub.db.update_item(item_id, **fields)


def _write(tmp_hub, name, data=MP4_HEAD, subdir=None):
    path = tmp_hub.disk.root / (f"{subdir}/{name}" if subdir else name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _ask(tmp_hub, action, limit=3):
    out = []
    code = cli.run(["names", action, str(limit)], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    return code, out


def test_control_a_clean_library_has_nothing_to_repair(tmp_hub):
    """Control first: the route answers, the disk is real, nothing moves."""
    _write(tmp_hub, "clip.mp4")
    reply = tmp_hub.client.post("/api/names/fix?dryRun=1", json={}).json()
    assert reply["dryRun"] is True, reply
    assert reply["candidates"] == 0 and reply["wouldRepair"] == 0, reply
    assert reply["repaired"] == 0, reply
    assert not (tmp_hub.disk.root / NAMES_REPAIR_JOURNAL).exists()


def test_preview_promises_the_move_and_touches_nothing(tmp_hub):
    _enqueue(tmp_hub, "fx-preview", status="complete", finalName="TAPlv7 babc4e3c")
    path = _write(tmp_hub, "TAPlv7 babc4e3c")
    reply = tmp_hub.client.post("/api/names/fix?dryRun=1", json={}).json()
    assert reply["wouldRepair"] == 1 and reply["repaired"] == 0, reply
    assert reply["moves"][0]["to"] == "TAPlv7 babc4e3c.mp4", reply
    assert path.exists(), "a preview renamed the file"
    assert (tmp_hub.disk.root / "TAPlv7 babc4e3c.mp4").exists() is False
    assert tmp_hub.db.get_item("fx-preview")["finalName"] == "TAPlv7 babc4e3c"


def test_fix_moves_the_file_and_the_row_together(tmp_hub):
    _enqueue(tmp_hub, "fx-fix", status="complete", finalName="Tag Team cc6f3581")
    old = _write(tmp_hub, "Tag Team cc6f3581")
    reply = tmp_hub.client.post("/api/names/fix", json={}).json()
    assert reply["repaired"] == 1, reply
    assert reply["dryRun"] is False, reply
    new = tmp_hub.disk.root / "Tag Team cc6f3581.mp4"
    assert new.exists() and not old.exists(), "the file did not move"
    # The row follows the file, or every later final_path() lookup misses.
    assert tmp_hub.db.get_item("fx-fix")["finalName"] == "Tag Team cc6f3581.mp4"
    assert tmp_hub.disk.final_path("Tag Team cc6f3581.mp4").exists()


def test_fix_journals_each_move(tmp_hub):
    _enqueue(tmp_hub, "fx-journal", status="complete", finalName="mystery")
    _write(tmp_hub, "mystery")
    reply = tmp_hub.client.post("/api/names/fix", json={}).json()
    journal = tmp_hub.disk.root / NAMES_REPAIR_JOURNAL
    assert journal.exists(), reply
    lines = [json.loads(line) for line in
             journal.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(lines) == 1, lines
    assert {"itemId", "from", "to", "at"} <= set(lines[0]), lines[0]
    assert lines[0]["to"] == "mystery.mp4", lines[0]
    # And the journal is not itself a library finding.
    body = tmp_hub.client.get("/api/names").json()
    assert body["noExtension"]["count"] == 0, body
    assert body["orphans"]["count"] == 0, body


def test_an_unsniffable_file_is_refused_and_left_alone(tmp_hub):
    """No signature, no rename: inventing an extension is worse than none."""
    _enqueue(tmp_hub, "fx-dark", status="complete", finalName="php blob")
    path = _write(tmp_hub, "php blob", UNKNOWN_HEAD)
    reply = tmp_hub.client.post("/api/names/fix", json={}).json()
    assert reply["repaired"] == 0 and reply["refused"] == 1, reply
    assert reply["refusals"][0]["reason"] == "unknown-type", reply
    assert path.exists() and path.name == "php blob"


def test_a_taken_target_name_is_refused_and_never_overwritten(tmp_hub):
    _enqueue(tmp_hub, "fx-clash", status="complete", finalName="clip")
    old = _write(tmp_hub, "clip", MP4_HEAD)
    keeper = _write(tmp_hub, "clip.mp4", b"already here, not yours")
    reply = tmp_hub.client.post("/api/names/fix", json={}).json()
    assert reply["refused"] == 1, reply
    assert reply["refusals"][0]["reason"] == "target-exists", reply
    assert old.exists(), "the dot-less file was removed anyway"
    assert keeper.read_bytes() == b"already here, not yours", "it was overwritten"
    assert tmp_hub.db.get_item("fx-clash")["finalName"] == "clip"


def test_the_repair_looks_in_the_items_own_subdir(tmp_hub):
    """A proxied row lives under Tor/; a root-level sweep would miss it entirely."""
    _enqueue(tmp_hub, "fx-tor", status="complete", finalName="onion clip",
             proxy="socks5://127.0.0.1:9055")
    path = _write(tmp_hub, "onion clip", subdir="Tor")
    reply = tmp_hub.client.post("/api/names/fix", json={}).json()
    assert reply["repaired"] == 1, reply
    assert (tmp_hub.disk.root / "Tor" / "onion clip.mp4").exists(), reply
    assert not path.exists()


def test_running_the_fix_twice_is_a_no_op(tmp_hub):
    _enqueue(tmp_hub, "fx-twice", status="complete", finalName="once only")
    _write(tmp_hub, "once only")
    assert tmp_hub.client.post("/api/names/fix", json={}).json()["repaired"] == 1
    second = tmp_hub.client.post("/api/names/fix", json={}).json()
    assert second["candidates"] == 0 and second["repaired"] == 0, second


def test_the_verb_reports_what_it_did(tmp_hub):
    _enqueue(tmp_hub, "fx-line", status="complete", finalName="Zayn Dom 291b5532")
    _write(tmp_hub, "Zayn Dom 291b5532")
    code, preview = _ask(tmp_hub, "preview")
    assert code == cli.EXIT_OK, preview
    joined = "\n".join(preview)
    assert "would rename 1 file(s)" in joined, joined
    assert "Zayn Dom 291b5532 -> Zayn Dom 291b5532.mp4" in joined, joined
    assert "nothing renamed - this was a preview" in joined, joined
    code, fix = _ask(tmp_hub, "fix")
    assert code == cli.EXIT_OK, fix
    assert any("renamed 1 file(s)" in line for line in fix), fix
    assert any("journal" in line for line in fix), fix
