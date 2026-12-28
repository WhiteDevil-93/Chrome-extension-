"""``scraper dedup`` — the only place the index learns what is actually on disk.

A discovery run can honestly claim one thing about an asset: that it handed the
URL off. That is not "the bytes are here", and an index that treated the two as
the same sentence would bury every asset whose download failed. So the run writes
``queued`` and suppresses nothing, and this command is where the stronger claim
arrives — which makes the pair of tests below the interesting ones: a remembered
asset with an artefact behind it disappears from the next run, and a remembered
asset without one does not.

``forget`` gets the same treatment from the other side: it is what turns a wrong
entry back into a re-discovery, and it says so when there was nothing to forget.
"""

from __future__ import annotations

from _servers import Response, Router, serve

from scraper import cli

GALLERY = Response(
    200,
    b'<html><body><video src="/media/a.mp4"></video></body></html>',
    {"Content-Type": "text/html; charset=utf-8"},
)


def test_a_remembered_asset_with_an_artifact_is_not_rediscovered(tmp_path, monkeypatch, capsys):
    """The whole point of the index, from the command line in and out."""
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "state.sqlite3"))
    with serve(Router(routes={"/watch": GALLERY})) as srv:
        seed, media = srv.url_for("/watch"), srv.url_for("/media/a.mp4")
        (tmp_path / "a.mp4").write_bytes(b"\0" * 4096)

        assert cli.main(
            ["dedup", "remember", media, "--file", str(tmp_path / "a.mp4"), "--size", "4096"]
        ) == 0
        capsys.readouterr()

        # --fresh so the page is read again: the only thing left to stop the asset
        # with is the index, which is exactly what this is testing.
        code = cli.main(["run", seed, "--out", str(tmp_path / "out"), "--fresh"])
        out = capsys.readouterr().out

    assert code == 3
    assert "1 already known" in out
    assert "no media evidenced; nothing written" in out
    assert not (tmp_path / "out").exists()


def test_an_asset_remembered_without_evidence_is_rediscovered(tmp_path, monkeypatch, capsys):
    """``complete`` with no path is a claim the index will not spend a skip on.

    And it is not even stored as that: the row keeps the weaker status, so what
    the file says later matches what anyone could check about it.
    """
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "state.sqlite3"))
    with serve(Router(routes={"/watch": GALLERY})) as srv:
        seed, media = srv.url_for("/watch"), srv.url_for("/media/a.mp4")

        assert cli.main(["dedup", "remember", media]) == 0
        noted = capsys.readouterr().out
        assert "recorded as queued" in noted

        code = cli.main(["run", seed, "--out", str(tmp_path / "out"), "--fresh"])
        out = capsys.readouterr().out

    assert code == 0
    assert "1 handed off" in out
    assert media in (tmp_path / "out" / f"{cli.default_name(seed)}.m3u8").read_text(
        encoding="utf-8"
    )


def test_forgetting_an_asset_gives_it_back_to_the_next_run(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "state.sqlite3"))
    with serve(Router(routes={"/watch": GALLERY})) as srv:
        seed, media = srv.url_for("/watch"), srv.url_for("/media/a.mp4")
        cli.main(["dedup", "remember", media, "--file", str(tmp_path / "a.mp4"), "--size", "4096"])
        capsys.readouterr()

        assert cli.main(["dedup", "forget", media]) == 0
        assert f"forgot  {media}" in capsys.readouterr().out
        # Nothing to forget the second time, and a script can tell.
        assert cli.main(["dedup", "forget", media]) == 1
        assert "nothing stored for" in capsys.readouterr().out

        code = cli.main(["run", seed, "--out", str(tmp_path / "out"), "--fresh"])
        capsys.readouterr()

    assert code == 0


def test_a_listing_prints_the_entries_and_their_evidence(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "state.sqlite3"))
    assert cli.main(
        ["dedup", "remember", "http://127.0.0.1:8099/media/a.mp4",
         "--file", "library/a.mp4", "--size", "4096"]
    ) == 0
    assert cli.main(["dedup", "remember", "http://127.0.0.1:8099/media/b.mp4"]) == 0
    capsys.readouterr()

    assert cli.main(["dedup", "list"]) == 0
    out = capsys.readouterr().out

    assert "entries total=2" in out
    # One asset with bytes behind it, one bare claim: the claim was recorded as
    # what it is, not as the status the command line asked for.
    assert "complete=1" in out and "queued=1" in out
    assert "library/a.mp4" in out
    assert "http://127.0.0.1:8099/media/b.mp4" in out


def test_an_empty_index_says_so_rather_than_printing_nothing(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SCRAPER_DEDUP", str(tmp_path / "dedup.sqlite3"))
    assert cli.main(["dedup", "list"]) == 0
    assert "nothing the next run would skip" in capsys.readouterr().out
