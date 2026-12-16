"""RT-NAMEAUDIT: the hub never read its own library back.

Every other verb asks the database. This asks the folder the operator actually
opens. Measured 2026-12-16 over `A:\\Downloads\\Ablierated`: 1646 files, 29
subdirs, and inside them

• **53 distinct names with no extension at all, claimed by 61 rows** — every one
  of those rows `complete`, sizes 3.3–9.8 MB, and the bytes are genuine
  (`ftypisom` → MP4). Windows cannot open them by name and a dedupe pass cannot
  type them. `sniff_container` (disk.py:139) exists precisely for this and ships
  2026-12-14, but it acts at rename time, so it never repaired what had already
  landed: every extensionless file has an mtime on or before 12-14 and there are
  none from 12-15 or 12-16. The leak is plugged; the residue was invisible.
• **1 zero-byte file**, `Gay Gooning 576895548.php` — a `.php` in a media root is
  a scrape that handed over the wrong link.
• files no row claims, which the hub had never counted. `.json` is excluded as a
  deliberate companion (hub sidecar at disk.py:553, native host at host.js:590,
  and db.py:184 calls a hub file *without* one the anomaly), so "unclaimed" means
  "not a hub download" — not trash.

The audit is read-only on purpose: a repair renames files in the operator's
library, and that is their call, not a background sweep's.
"""

from __future__ import annotations

from hub import cli

MP4_HEAD = b"\x00\x00\x00 ftypisom" + b"\x00" * 24
MKV_HEAD = b"\x1a\x45\xdf\xa3" + b"\x00" * 24


def _enqueue(tmp_hub, item_id, **fields):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    if fields:
        tmp_hub.db.update_item(item_id, **fields)


def _write(tmp_hub, name, data=b"\x00" * 32):
    path = tmp_hub.disk.root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _names(tmp_hub, limit=3):
    out = []
    code = cli.run(["names", str(limit)], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    return code, out


def test_control_an_empty_root_scans_clean(tmp_hub):
    """Control first: the route answers, the root is real, nothing is wrong."""
    body = tmp_hub.client.get("/api/names").json()
    assert body["scanned"] == 0, body
    assert body["root"] == str(tmp_hub.disk.root), body
    assert body["noExtension"]["count"] == 0, body
    code, out = _names(tmp_hub)
    assert code == cli.EXIT_OK, out
    assert any("clean" in line for line in out), out


def test_a_claimed_extensionless_mp4_is_reported_with_its_container(tmp_hub):
    _enqueue(tmp_hub, "nm-clip", status="complete", finalName="Tag Team cc6f3581")
    _write(tmp_hub, "Tag Team cc6f3581", MP4_HEAD)
    dead = tmp_hub.client.get("/api/names").json()["noExtension"]
    assert dead["count"] == 1, dead
    assert dead["unsniffable"] == 0, dead
    assert dead["examples"][0]["sniff"] == ".mp4", dead
    assert dead["examples"][0]["wouldBecome"] == "Tag Team cc6f3581.mp4", dead


def test_an_extensionless_file_no_row_claims_is_not_a_naming_bug(tmp_hub):
    """Same bytes, no row: it is somebody else's file, not the hub's naming defect."""
    _write(tmp_hub, "someone elses", MP4_HEAD)
    body = tmp_hub.client.get("/api/names").json()
    assert body["noExtension"]["count"] == 0, body
    assert body["orphans"]["count"] == 1, body


def test_a_sidecar_is_companion_not_orphan(tmp_hub):
    _write(tmp_hub, "clip.mp4.json", b"{}")
    body = tmp_hub.client.get("/api/names").json()
    assert body["orphans"]["count"] == 0, body
    assert body["scanned"] == 1, body


def test_a_zero_byte_file_is_named_and_its_claim_reported(tmp_hub):
    _enqueue(tmp_hub, "nm-empty", status="complete", finalName="Gay Gooning.php")
    _write(tmp_hub, "Gay Gooning.php", b"")
    _write(tmp_hub, "stray.php", b"")
    empty = tmp_hub.client.get("/api/names").json()["zeroByte"]
    assert empty["count"] == 2, empty
    claimed = {row["name"]: row["claimed"] for row in empty["examples"]}
    assert claimed == {"Gay Gooning.php": True, "stray.php": False}, claimed


def test_in_flight_bodies_and_segment_workspaces_are_not_contents(tmp_hub):
    """.part and .<itemId>-segments/ belong to the lane, not to the library."""
    _write(tmp_hub, "clip.mp4.part", MP4_HEAD)
    _write(tmp_hub, ".item-1-segments/seg.m4s", MKV_HEAD)
    _enqueue(tmp_hub, "nm-live", status="complete", finalName="clip.mp4")
    _write(tmp_hub, "clip.mp4", MP4_HEAD)
    body = tmp_hub.client.get("/api/names").json()
    # Two in-flight artefacts on disk, one library file: if either leaked in,
    # scanned is 3 and the operator is told their library holds a half-written
    # body and somebody's temp segments.
    assert body["scanned"] == 1, body
    assert body["claimed"] == 1, body
    assert body["orphans"]["count"] == 0, body


def test_the_verb_shows_the_rename_it_would_suggest(tmp_hub):
    _enqueue(tmp_hub, "nm-line", status="complete", finalName="TAPlv7 babc4e3c")
    _write(tmp_hub, "TAPlv7 babc4e3c", MP4_HEAD)
    code, out = _names(tmp_hub)
    joined = "\n".join(out)
    assert code == cli.EXIT_OK, joined
    assert "no extension  1 file(s)" in joined, joined
    assert "TAPlv7 babc4e3c -> TAPlv7 babc4e3c.mp4" in joined, joined


def test_an_unsniffable_extensionless_file_promises_no_rename(tmp_hub):
    """No signature, no claim: the audit must not invent an extension."""
    _enqueue(tmp_hub, "nm-dark", status="complete", finalName="mystery blob")
    _write(tmp_hub, "mystery blob", b"<?php echo 1; ?>" + b"\x00" * 16)
    dead = tmp_hub.client.get("/api/names").json()["noExtension"]
    assert dead["unsniffable"] == 1, dead
    assert dead["examples"][0]["wouldBecome"] is None, dead
    assert "(sniff found nothing)" in "\n".join(_names(tmp_hub)[1])


def test_a_hub_without_the_route_asks_for_a_restart(tmp_hub, monkeypatch):
    """Back-compat: an up hub on an older build is a different action than a down one.

    Both shapes are covered because the real one is not the obvious one — measured
    against the running hub, an unknown GET answers 405, not 404.
    """
    real_get = cli.get
    for answered in (404, 405):
        def not_here(base, token, path, *args, **kwargs):
            if path.startswith("/api/names"):
                return answered, {"detail": "Method Not Allowed"}
            return real_get(base, token, path, *args, **kwargs)
        monkeypatch.setattr(cli, "get", not_here)
        code, out = _names(tmp_hub)
        assert code == cli.EXIT_NO_HUB, (answered, out)
        assert "/api/names" in out[0] and "restart" in out[0], (answered, out)
        assert "clean" not in "\n".join(out), (answered, out)


def test_an_unexpected_status_is_not_reported_as_a_clean_library(tmp_hub, monkeypatch):
    """No answer is never the same as an empty library."""
    real_get = cli.get

    def broken(base, token, path, *args, **kwargs):
        if path.startswith("/api/names"):
            return 500, {"error": "boom"}
        return real_get(base, token, path, *args, **kwargs)

    monkeypatch.setattr(cli, "get", broken)
    code, out = _names(tmp_hub)
    assert code == cli.EXIT_NO_HUB, out
    assert "500" in out[0], out
