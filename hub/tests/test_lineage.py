"""RT-LINEAGE — a retry is a new row, and nothing said whose.

The console's Retry button does not re-arm in place (`/command {type:'retry'}`
does that; the button falls back to a clone when the command is refused), so the
clone gets a NEW itemId built out of the old one — `retry-${parent}-${Date.now()}`
at ui/console.js. Measured 2026-12-16 on the live table: 42 rows start with
`retry-`, nested three deep
(`retry-retry-retry-e1f0ae92…-1797231910898-1797236663114`), and the only record
of the ancestor is that string. Two things follow, both measured: attempts' PK is
(itemId, attempt, lane) so each generation starts a fresh trail (121 rows, 121
distinct itemIds, one row each), and `hub attempts` on the fourth generation
answers "no try recorded yet" about a file the operator has watched fail three
times. Nothing is derived from the id string: SCHEMA_V21 carries the measurement
that shows why.
"""

import pytest


def _enqueue(tmp_hub, item_id, **fields):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [dict({"itemId": item_id,
                        "url": f"https://cdn.test/{item_id}.mp4"}, **fields)]})
    assert response.status_code == 200, response.text
    return response


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _chain(tmp_hub, *pairs):
    """Enqueue [(child, parent), ...] in order."""
    for item_id, parent in pairs:
        _enqueue(tmp_hub, item_id, parentItem=parent)


def test_v21_adds_the_column_and_records_the_version(tmp_hub):
    """CONTROL: the migration ran on this database, so every assertion below
    measures a column that exists rather than a NULL that means "never added"."""
    cols = {row[1] for row in tmp_hub.db.conn.execute(
        "PRAGMA table_info(items)").fetchall()}
    assert "parentItem" in cols
    version = tmp_hub.db.conn.execute(
        "SELECT MAX(version) FROM schema_version").fetchone()[0]
    assert version >= 21


def test_the_wire_field_reaches_the_row(tmp_hub):
    """The three places a new column has died before: the protocol model, the
    JobManager row dict, and the INSERT. A field missing from any of the three
    answers NULL and nobody logs it."""
    _enqueue(tmp_hub, "gen-1-child", parentItem="gen-0-root")
    assert tmp_hub.db.get_item("gen-1-child")["parentItem"] == "gen-0-root"


def test_a_row_that_never_said_stays_null(tmp_hub):
    """NULL is a claim, not a gap-filler: first-generation rows and rows from
    before v21 answer the same way, and neither is a failure to record."""
    _enqueue(tmp_hub, "first-generation")
    assert tmp_hub.db.get_item("first-generation")["parentItem"] is None


def test_update_item_can_write_it_too(tmp_hub):
    """The allowlist trap this file already names twice: a real column outside
    that set is dropped by a `continue` with no log."""
    _enqueue(tmp_hub, "rearm-later")
    tmp_hub.db.update_item("rearm-later", parentItem="older-row")
    assert tmp_hub.db.get_item("rearm-later")["parentItem"] == "older-row"


def test_the_walk_is_oldest_first_and_counts_generations(tmp_hub):
    _chain(tmp_hub, ("gen-0", None), ("gen-1", "gen-0"), ("gen-2", "gen-1"),
           ("gen-3", "gen-2"))
    chain = tmp_hub.db.lineage("gen-3")
    assert [entry["itemId"] for entry in chain] == ["gen-0", "gen-1", "gen-2", "gen-3"]
    assert [entry["generation"] for entry in chain] == [0, 1, 2, 3]
    assert [entry["missing"] for entry in chain] == [False] * 4
    assert chain[0]["status"] is not None


def test_a_single_row_is_a_chain_of_one(tmp_hub):
    _enqueue(tmp_hub, "only-child")
    chain = tmp_hub.db.lineage("only-child")
    assert [entry["itemId"] for entry in chain] == ["only-child"]
    assert chain[0]["missing"] is False


def test_an_absent_ancestor_is_said_not_invented(tmp_hub):
    """The console can name a parent the hub has pruned. That is a fact about the
    table, and the card has to be able to tell it from "no parent"."""
    _enqueue(tmp_hub, "orphan", parentItem="pruned-long-ago")
    chain = tmp_hub.db.lineage("orphan")
    assert [entry["itemId"] for entry in chain] == ["pruned-long-ago", "orphan"]
    assert chain[0]["missing"] is True
    assert chain[0]["status"] is None
    assert chain[1]["missing"] is False


def test_a_parent_cycle_ends_the_walk(tmp_hub):
    """Not hypothetical as a shape: ids in the live table already carry three
    `retry-` prefixes, so a hand-edit that points a parent at its own child must
    cost a capped walk, not a hung CLI."""
    _enqueue(tmp_hub, "cycle-a")
    _enqueue(tmp_hub, "cycle-b")
    tmp_hub.db.update_item("cycle-a", parentItem="cycle-b")
    tmp_hub.db.update_item("cycle-b", parentItem="cycle-a")
    chain = tmp_hub.db.lineage("cycle-a")
    assert [entry["itemId"] for entry in chain] == ["cycle-b", "cycle-a"]


def test_a_self_parent_ends_the_walk(tmp_hub):
    _enqueue(tmp_hub, "ouroboros")
    tmp_hub.db.update_item("ouroboros", parentItem="ouroboros")
    assert [entry["itemId"] for entry in tmp_hub.db.lineage("ouroboros")] == ["ouroboros"]


def test_the_walk_is_capped(tmp_hub):
    """Capped by generations, and the cap keeps the deepest rows — the ones the
    question is about — so the oldest entry is not claimed to be the root."""
    _chain(tmp_hub, ("cap-0", None), ("cap-1", "cap-0"), ("cap-2", "cap-1"),
           ("cap-3", "cap-2"), ("cap-4", "cap-3"))
    chain = tmp_hub.db.lineage("cap-4", limit=2)
    assert [entry["itemId"] for entry in chain] == ["cap-3", "cap-4"]


def test_the_attempts_endpoint_carries_the_chain(tmp_hub, hub_base):
    token = tmp_hub.config["token"]
    _chain(tmp_hub, ("api-0", None), ("api-1", "api-0"))
    response = tmp_hub.client.get("/attempts", params={"itemId": "api-1"},
                                  headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    body = response.json()
    assert [entry["itemId"] for entry in body["lineage"]] == ["api-0", "api-1"]
    # The trail this row owns is still empty — that is the whole asymmetry the
    # lineage line exists to cover.
    assert body["attempts"] == []


def test_the_card_names_the_chain(tmp_hub, hub_base):
    token = tmp_hub.config["token"]
    _chain(tmp_hub, ("card-0", None), ("card-1", "card-0"))
    out = []
    assert cli_run(tmp_hub, hub_base, token, "card-1", out) == 0
    assert out[0] == "lineage: card-0 -> card-1", out
    # The row's own trail is empty, and the card says so AFTER naming the chain.
    assert any("no try recorded yet" in line for line in out), out


def test_a_card_with_no_chain_prints_no_line(tmp_hub, hub_base):
    """Falsifier for printing an empty chain: a first-generation row has a chain
    of one, and a line saying `lineage: card-solo` is noise that would also
    reorder every existing attempts assertion."""
    token = tmp_hub.config["token"]
    _enqueue(tmp_hub, "card-solo")
    out = []
    assert cli_run(tmp_hub, hub_base, token, "card-solo", out) == 0
    assert not any("lineage:" in line for line in out), out


def cli_run(tmp_hub, base, token, item_id, out):
    from hub import cli
    return cli.run(["attempts", item_id], base=base, token=token, out=out.append)
