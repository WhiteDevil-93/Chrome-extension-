"""The dedup index: what this machine has already seen, and for how long.

The failure this exists for is a repeat run re-listing the same forty assets with
fresh tokens, and the failure *of* such an index is worse: an asset waved away
forever on the strength of one failed fetch. Every test here sits on one side of
that pair.

* a TTL is not decoration — advance the clock and the asset is unknown again, and
  ``prune`` is what keeps the file from holding it anyway;
* an entry that only records a status is not a hit, because "we queued that once"
  and "we have that" are different claims;
* a signed URL and its stripped twin stay two entries, since one answers 403;
* the cap evicts the oldest, not the newest — the extension's index once evicted
  the assets that were actually in the library.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from scraper.output import (
    COMPLETE,
    FAILED,
    QUEUED,
    AcquisitionItem,
    DedupStore,
    default_dedup_path,
    item_entry,
)

URL = "http://127.0.0.1:8099/media/a.mp4"
SIGNED = "http://127.0.0.1:8099/media/a.mp4?Signature=abc&Policy=p&Key-Pair-Id=k"
UNSIGNED_TWIN = "http://127.0.0.1:8099/media/a.mp4"


def store(tmp_path, clock=None, **overrides) -> DedupStore:
    index = DedupStore(tmp_path / "dedup.sqlite3", clock=clock or (lambda: 1_000.0), **overrides)
    original_remember = index.remember

    def remember(url, **kwargs):
        # Keep the public row's relative path, but give the read-time artifact
        # check a real file beside the temporary database.
        value = kwargs.get("path")
        if value:
            candidate = Path(value)
            if not candidate.is_absolute():
                candidate = tmp_path / candidate
            if not candidate.exists():
                candidate.parent.mkdir(parents=True, exist_ok=True)
                candidate.write_bytes(b"\0" * max(1, int(kwargs.get("size") or 1)))
        return original_remember(url, **kwargs)

    index.remember = remember
    return index


# -- TTL --------------------------------------------------------------------


def test_an_entry_expires_and_the_asset_becomes_unknown_again(tmp_path, clock):
    """An index without a TTL is a permanent "no" whose evidence was one download.

    The clock is the injected one, so "expired" is a thing a test can make
    happen rather than a thing it waits for.
    """
    with store(tmp_path, clock=clock) as index:
        index.remember(URL, size=4096, path="library/a.mp4", status=COMPLETE)
        assert index.known(URL) is not None

        clock.advance(90 * 86400 + 1)
        assert index.known(URL) is None

        # A run may claim it again, and the claim gets a fresh window.
        index.remember(URL, size=4096, path="library/a.mp4", status=COMPLETE)
        assert index.known(URL) is not None


def test_prune_drops_expired_rows_and_only_them(tmp_path, clock):
    with store(tmp_path, clock=clock) as index:
        index.remember(URL, size=1, path="a", status=COMPLETE)
        clock.advance(10)
        index.remember("http://127.0.0.1:8099/media/b.mp4", size=1, path="b", status=COMPLETE)
        # Five seconds short of the second entry's own window, so the difference
        # between the two rows is the TTL and nothing else.
        clock.advance(90 * 86400 - 5)

        assert index.prune() == {"expired": 1, "trimmed": 0}
        assert index.entry(URL) is None
        assert index.known("http://127.0.0.1:8099/media/b.mp4") is not None


def test_the_cap_evicts_the_oldest_not_the_newest(tmp_path, clock):
    """5000 is the shape; the rule is that the recent ones survive.

    The extension's index once evicted the wrong end of its own list and stopped
    recognising files that were sitting in the library.
    """
    with store(tmp_path, clock=clock, limit=2) as index:
        for step in range(4):
            index.remember(f"http://127.0.0.1:8099/media/{step}.mp4", size=1,
                           path=str(step), status=COMPLETE)
            clock.advance(1)
        counts = index.prune()

        assert counts["trimmed"] == 2
        # A list, not a set: {False, True} is the same set whichever two survived,
        # and "which two" is the whole assertion.
        kept = [index.entry(f"http://127.0.0.1:8099/media/{step}.mp4") is not None
                for step in range(4)]
        assert kept == [False, False, True, True]


# -- what counts as a hit ---------------------------------------------------


def test_an_entry_with_no_artifact_behind_it_is_not_a_hit(tmp_path):
    """Status alone is not evidence: one failed fetch must not bury an asset.

    The row is still there — ``entry`` reads it — because the report wants to say
    what happened; it is simply not entitled to suppress the asset again.
    """
    with store(tmp_path) as index:
        index.remember(URL, status=FAILED)
        assert index.known(URL) is None
        assert index.entry(URL) is not None

        index.remember(URL, size=4096, path="library/a.mp4", status=COMPLETE)
        hit = index.known(URL)
        assert hit is not None and hit.has_artifact
        assert hit.path == "library/a.mp4"


def test_a_queued_handoff_is_not_yet_an_asset_we_have(tmp_path):
    """What a discovery run writes; what it must not imply."""
    with store(tmp_path) as index:
        index.remember(URL)
        assert index.known(URL) is None
        assert index.entry(URL).status == QUEUED


def test_claiming_complete_with_nothing_behind_it_is_stored_as_queued(tmp_path):
    """The store keeps no status that no read would honour.

    A row that says ``complete`` with no size and no path reassures every later
    reader and suppresses nothing for the index — the worst pair available, and
    one line of a wrapper script away. So the weaker truth is what lands.
    """
    with store(tmp_path) as index:
        assert index.remember(URL, status=COMPLETE).status == QUEUED
        assert index.entry(URL).status == QUEUED
        # Half the evidence is still no artefact: a size nobody can open.
        assert index.remember(URL, status=COMPLETE, size=4096).status == QUEUED
        landed = index.remember(URL, status=COMPLETE, size=4096, path="library/a.mp4")
        assert landed.status == COMPLETE
        assert index.known(URL) is not None


def test_the_hash_remembers_bytes_that_moved(tmp_path):
    """Same content, new path: the question the URL cannot answer.

    The alias row carries no hash of its own, so "do we have these bytes?" stays
    answerable in exactly one place — the row that actually has the artefact.
    """
    with store(tmp_path) as index:
        payload = b"\0" * 7
        digest = f"sha256:{hashlib.sha256(payload).hexdigest()}"
        index.remember(URL, content_hash=digest, size=len(payload), path="a", status=COMPLETE)
        moved = "http://cdn.example.org/relocated/a.mp4"
        alias = index.remember(moved, content_hash=digest)

        hit = index.known_hash(digest)
        assert hit is not None and hit.key == index.known(URL).key
        assert alias.kind == "alias"
        assert index.entry(moved).hash is None


def test_a_signed_url_and_its_stripped_twin_are_not_one_asset(tmp_path):
    """The rule the index inherits from the URL vocabulary, stated once.

    Dropping ``Signature`` beside ``Policy`` and ``Key-Pair-Id`` leaves a URL that
    answers 403, so the two are not interchangeable — and an index that called
    them one asset would claim a file by the address that cannot fetch it.
    """
    with store(tmp_path) as index:
        index.remember(SIGNED, size=4096, path="a", status=COMPLETE)
        assert index.known(SIGNED) is not None
        assert index.known(UNSIGNED_TWIN) is None


def test_a_remembered_url_loses_what_a_page_mints_every_time(tmp_path):
    """A page load changes ``rnd``; it does not change the asset.

    Only when the URL is *unsigned*: for a signed one the query is one credential
    and no parameter is noise.
    """
    with store(tmp_path) as index:
        index.remember(URL, size=1, path="a", status=COMPLETE)
        assert index.known(f"{URL}?rnd=77&q=240p") is None, "a quality selector is a new asset"
        assert index.known(f"{URL}?rnd=77") is not None


def test_forget_undoes_a_remember(tmp_path):
    """The operator's escape hatch, so a wrong entry is not a permanent verdict."""
    with store(tmp_path) as index:
        index.remember(URL, size=1, path="a", status=COMPLETE)
        assert index.forget(URL) is True
        assert index.known(URL) is None
        assert index.forget(URL) is False


def test_the_counts_read_out_for_the_doctor(tmp_path):
    with store(tmp_path) as index:
        index.remember(URL)
        index.remember("http://127.0.0.1:8099/b.mp4", size=1, path="b", status=COMPLETE)
        index.remember("http://127.0.0.1:8099/c.mp4", status=FAILED)
        counts = index.counts()
    assert counts == {"queued": 1, "complete": 1, "failed": 1, "total": 3, "expired": 0}


def test_remembering_again_refreshes_the_window(tmp_path, clock):
    with store(tmp_path, clock=clock) as index:
        index.remember(URL, size=1, path="a", status=COMPLETE)
        clock.advance(80 * 86400)
        index.remember(URL, size=1, path="a", status=COMPLETE)
        clock.advance(80 * 86400)
        assert index.known(URL) is not None


# -- what is stored ---------------------------------------------------------


def test_a_remembered_asset_carries_no_headers(tmp_path):
    """The index is durable, so it keeps identity and no credential.

    A Cookie copied here would be a second place to scrub, and the sidecar is
    already the record of which session an item needs.
    """
    item = AcquisitionItem(url=URL, headers=(("Cookie", "sid=operator-value"),), referer="x")
    fields = item_entry(item)
    assert fields["url"] == URL
    assert "operator-value" not in repr(fields)
    assert "headers" not in fields


# -- reading the index as a list -----------------------------------------


def test_a_listing_shows_what_the_next_run_would_skip(tmp_path, clock):
    """Newest first, and nothing the next run would not act on.

    An expired row is still in the table — `counts` reports it — but a listing is
    read as "what will this run drop", and an expired entry drops nothing.
    """
    with store(tmp_path, clock=clock) as index:
        index.remember(URL, size=1, path="old", status=COMPLETE)
        clock.advance(60)
        index.remember("http://127.0.0.1:8099/media/b.mp4", size=2, path="new", status=COMPLETE)
        clock.advance(90 * 86400 - 30)

        assert [(row.path, row.status) for row in index.rows()] == [("new", COMPLETE)]
        assert [row.path for row in index.rows(include_expired=True)] == ["new", "old"]


def test_a_listing_honours_its_limit_from_the_recent_end(tmp_path, clock):
    with store(tmp_path, clock=clock) as index:
        for step in range(5):
            index.remember(f"http://127.0.0.1:8099/media/{step}.mp4", size=1,
                           path=str(step), status=COMPLETE)
            clock.advance(1)
        assert [row.path for row in index.rows(limit=2)] == ["4", "3"]
        assert index.rows(limit=0) == []


def test_a_fresh_machine_gets_its_index_directory(tmp_path, monkeypatch):
    """The index lives beside state, in a directory a first run has no right to expect.

    ``default_dedup_path`` derives from the state path, so on a machine where
    nothing has run yet both parents are missing. This is the same first-fetch
    crash as the state file, one layer over: without the mkdir the very first
    handoff dies on ``unable to open database file``.
    """
    monkeypatch.setenv("SCRAPER_STATE", str(tmp_path / "never" / "made" / "state.sqlite3"))
    path = default_dedup_path()
    assert not path.parent.exists()
    with DedupStore(path, clock=lambda: 1_000.0) as index:
        index.remember(URL, size=4096, path="library/a.mp4", status=COMPLETE)
        artifact = path.parent / "library" / "a.mp4"
        artifact.parent.mkdir(parents=True, exist_ok=True)
        artifact.write_bytes(b"\0" * 4096)
        assert index.known(URL) is not None
    assert path.exists()



def test_missing_or_changed_artifact_is_not_a_hit(tmp_path):
    payload = b"\0" * 7
    digest = f"sha256:{hashlib.sha256(payload).hexdigest()}"
    with store(tmp_path) as index:
        index.remember(URL, content_hash=digest, size=len(payload), path="a", status=COMPLETE)
        artifact = tmp_path / "a"
        artifact.unlink()
        assert index.known(URL) is None
        assert index.known_hash(digest) is None

        artifact.write_bytes(payload)
        assert index.known(URL) is not None
        artifact.write_bytes(b"X" * len(payload))
        assert index.known(URL) is None
        assert index.known_hash(digest) is None
