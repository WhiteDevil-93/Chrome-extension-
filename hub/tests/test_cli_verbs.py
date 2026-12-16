"""RT-CLI: `hub status|lanes|tail|attempts` must work from a bare shell.

The reason these verbs exist is that every hub route except the shell is
bearer-gated and the token is not in config.json — it is in the OS credential
store — so the operator had no way to ask the running hub a question without
going through the extension or a browser tab. These tests pin the three verbs
against a live hub process, plus the two failure answers that matter at 2am:
nothing listening, and the wrong token. They are different exit codes because
they are different actions.
"""

import subprocess
import sys
from pathlib import Path

import pytest

from hub import cli


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _lines(collector):
    return [line for line in collector if line]


def _enqueue(tmp_hub, item_id, url=None):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": url or f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    assert response.json().get("duplicate") is False


def test_status_answers_from_the_running_hub(tmp_hub, hub_base):
    """Control first: the hub is up and the queue has rows before the verb speaks."""
    _enqueue(tmp_hub, "cli-1")
    _enqueue(tmp_hub, "cli-2")
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    text = "\n".join(_lines(out))
    assert "hub ok" in text
    assert f"port {tmp_hub.port}" in text
    assert "table 2:" in text, text
    assert "2 queued" in text, text


def test_status_says_the_hub_is_not_listening(hub_base):
    """Port 1 is nothing's; a dead hub must not print an empty screen."""
    out = []
    code = cli.run(["status"], base="http://127.0.0.1:1", token="tok", out=out.append)
    assert code == cli.EXIT_NO_HUB
    assert _lines(out) == ["hub: not listening"]


def test_status_distinguishes_the_wrong_token(tmp_hub, hub_base):
    out = []
    code = cli.run(["status"], base=hub_base, token="not-the-hub-token", out=out.append)
    assert code == cli.EXIT_NO_TOKEN
    assert "refused" in " ".join(out)


def test_tail_prints_the_newest_rows_and_says_how_many(tmp_hub, hub_base):
    for n in range(3):
        _enqueue(tmp_hub, f"tail-{n}")
    out = []
    code = cli.run(["tail", "2"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    lines = _lines(out)
    # /api/jobs is newest-first, so tail also shows newest-first.
    assert len([line for line in lines if " queued " in f" {line} "]) == 2
    # RT-TAILID: the id leads the line, so a row on a terminal is addressable.
    assert lines[0].startswith("tail-"), lines[0]
    # The count is a table fact, not a response length: tail asks for the newest
    # N rows, so the footer has to say how much of the table it did NOT show.
    assert lines[-1].startswith("(newest 2 of 3 rows in the table;"), lines[-1]


def test_tail_prints_the_hop_and_says_which_dialect_it_is(tmp_hub, hub_base):
    """RT-TAILHOP: `route` (the hop that carried the bytes) and `proxy` (the exit chosen
    at enqueue, RT-PROXYCOL) are two claims. Printed in one column without a marker they
    read as one, so a queued row would claim the Tor line for a byte it never pulled -
    the same false all-clear RT-ROUTE refuses to make with its (unstamped) bucket.
    """
    _enqueue(tmp_hub, "hop-proven")
    _enqueue(tmp_hub, "hop-planned")
    _enqueue(tmp_hub, "hop-silent")
    tmp_hub.db.update_item("hop-proven", route="socks5h://127.0.0.1:9055")
    tmp_hub.db.update_item("hop-planned", proxy="socks5h://127.0.0.1:9150")
    tmp_hub.db.update_item("hop-silent", proxy=None)   # determinism if the env carries a SOCKS
    out = []
    code = cli.run(["tail", "5"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    lines = _lines(out)
    def hop_of(prefix):
        line = next(l for l in lines if l.startswith(prefix))
        # itemId, status, hop are the first three fixed-width fields.
        return line.split()[2], line
    proven, planned, silent = hop_of("hop-proven"), hop_of("hop-planned"), hop_of("hop-silent")
    assert proven[0] == "tor:9055", proven[1]           # bare = it carried the bytes
    assert planned[0] == "tor:9150?", planned[1]        # ? = planned, not yet proven
    assert silent[0] == "-", silent[1]                  # silence, never a claimed home line
    footer = lines[-1]
    assert "1 planned, not yet proven" in footer, footer
    assert "1 with no hop" in footer, footer
    assert "bare = carried it, ? = chosen at enqueue" in footer, footer


def test_a_table_of_only_proven_hops_still_says_the_column_is_proven(tmp_hub, hub_base):
    """The silent case has to be a claim too: without it, a green tail that printed no
    dialect clause could mean 'all proven' or 'no hop column at all'."""
    _enqueue(tmp_hub, "hop-only")
    tmp_hub.db.update_item("hop-only", route="direct", proxy=None)
    out = []
    assert cli.run(["tail", "5"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    lines = _lines(out)
    assert "bypassed" in lines[0], lines[0]
    assert "hop column all proven" in lines[-1], lines[-1]


def test_tail_refuses_a_non_numeric_count(tmp_hub, hub_base):
    out = []
    code = cli.run(["tail", "lots"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS
    assert "not a number" in " ".join(out)


def test_lanes_finds_the_hosts_it_just_worked(tmp_hub, hub_base):
    """No host index exists, so the default scope is the newest rows."""
    _enqueue(tmp_hub, "lane-a", url="https://cdn.gff.network/p/alpha")
    _enqueue(tmp_hub, "lane-b", url="https://video-nss.xhcdn.com/x/beta")
    hosts = cli.newest_hosts(hub_base, tmp_hub.config["token"])
    assert hosts[:2] == ["video-nss.xhcdn.com", "cdn.gff.network"]
    out = []
    code = cli.run(["lanes"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    text = " ".join(out)
    assert "cdn.gff.network" in text and "video-nss.xhcdn.com" in text


def test_lanes_answers_for_a_named_host(tmp_hub, hub_base):
    """A host with no memory is a fact, not an error."""
    out = []
    code = cli.run(["lanes", "never.seen"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    lines = _lines(out)
    assert len(lines) == 1, out
    assert lines[0].startswith("never.seen: no lane memory yet"), out
    # RT-HELPVERBS: a NAMED host the ledger never saw is now also told what else
    # it could have been, because `hub lanes rest` used to answer exactly like
    # `hub lanes never.seen` with the same exit 0 — a misspelt sub-verb read as a
    # clean bill of health. Only a named host gets it: when the names came from
    # the newest rows, an empty ledger is a fact about the ledger, not a typo.
    assert "hub lanes census | hub lanes reset" in lines[0], out


def test_lanes_says_so_when_there_is_nothing_to_ask(tmp_hub, hub_base):
    """An empty queue is not the same sentence as a dead hub."""
    out = []
    code = cli.run(["lanes"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    assert _lines(out) == ["lanes: nothing in the queue to ask about - enqueue something, "
                           "or name a host: hub lanes <host>"]


def test_lanes_calls_a_dead_hub_dead(tmp_hub, hub_base):
    """The failure the previous test rules out: nothing listening, empty table."""
    out = []
    code = cli.run(["lanes"], base="http://127.0.0.1:1",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_NO_HUB
    assert _lines(out) == ["lanes: hub not listening"]


def test_an_unknown_verb_does_not_start_a_server(tmp_hub, hub_base):
    out = []
    code = cli.run(["up"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS
    assert "unknown verb" in " ".join(out)


def test_status_prints_the_hop_tally_and_keeps_unstamped_separate(tmp_hub, hub_base):
    """RT-ROUTE: '(unstamped)' is its own bucket. A missing stamp is not
    evidence of the home line, and the live table is 1035 unstamped of 1037 —
    folding them in would print a privacy claim the database cannot support."""
    _enqueue(tmp_hub, "cli-hop")
    tmp_hub.db.update_item("cli-hop", route="socks5h://127.0.0.1:9150")
    _enqueue(tmp_hub, "cli-bare")
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    text = "\n".join(_lines(out))
    hop_line = [line for line in _lines(out) if line.startswith("hops")]
    assert hop_line, text
    assert "tor:9150 1" in hop_line[0], hop_line[0]
    assert "1 unstamped" in hop_line[0], hop_line[0]


def test_status_names_the_host_behind_the_failures(tmp_hub, hub_base):
    """RT-HOSTS: the census counted failures by reason across four commits and
    never named a host, so "why is it skyrocketing" had no answer at the terminal
    either. The line prints the window because the count is not table-wide."""
    _enqueue(tmp_hub, "cli-host-1")
    _enqueue(tmp_hub, "cli-host-2")
    tmp_hub.db.update_item("cli-host-1", status="failed", errorClass="hub-offline")
    tmp_hub.db.update_item("cli-host-2", status="failed", errorClass="hub-offline")
    out = []
    code = cli.run(["status"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    host_lines = [line for line in _lines(out) if line.startswith("hosts")]
    assert host_lines, "\n".join(_lines(out))
    assert "failed cdn.test x2" in host_lines[0], host_lines[0]
    # RT-HOSTWINDOW: this fixture has two rows, so the window IS the table and the
    # honest coverage note is the population. The old assertion demanded
    # `last 1500 per status` on a two-row table, which is the exact truncation
    # claim the fix withdrew.
    assert "census over every row (" in host_lines[0], host_lines[0]
    assert "last 1500" not in host_lines[0], host_lines[0]
    # Expired has no rows, so it must not appear rather than appear as zero.
    assert "expired" not in host_lines[0], host_lines[0]


@pytest.mark.parametrize("value,expected", [
    ("socks5h://127.0.0.1:9150", "tor:9150"),
    ("socks5://127.0.0.1:9050", "tor:9050"),
    ("home", "home"),
    ("direct", "bypassed"),
    ("engine", "engine"),
    # RT-HOPWORD: the old comment here read "word does not lie about kind"
    # while the answer was tor:8080 for an http:// proxy - the word was the
    # one thing it could not know. An honest update of a pin of mine.
    ("http://proxy.test:8080", "http:8080"),
    ("weird", "weird"),
    ("127.0.0.1:9055", "proxy:9055"),
    ("/run/tor/socks", "/run/tor/socks"),
    ("socks5h://127.0.0.1", "tor"),
    ("", "?"),
])
def test_hop_word_says_one_ascii_word(value, expected):
    assert cli._hop_word(value) == expected


# RT-NEXT: /next had answered since RT-PRESENT with zero callers -- presentedAt
# was NULL in all 1226 live rows, so "At browser" always read zero and the
# dispense's move-forward promise had never been exercised. These pin the verb
# that makes it a hand-crank, and the routing the protocol promises.

def test_next_marks_a_bounded_batch_and_moves_forward(tmp_hub, hub_base):
    """Control first: three queued rows exist, the first ask takes two, and the
    second ask takes the remaining one rather than the same stale two."""
    _enqueue(tmp_hub, "nx-1")
    _enqueue(tmp_hub, "nx-2")
    _enqueue(tmp_hub, "nx-3")
    out = []
    assert cli.run(["next", "2"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    first = "\n".join(_lines(out))
    assert "marked 2" in first, first
    assert "1 still waiting" in first, first
    out = []
    assert cli.run(["next", "2"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    second = "\n".join(_lines(out))
    assert "marked 1" in second, second
    assert "0 still waiting" in second, second
    # The two asks handed out different rows: no item repeats.
    first_ids = set(first.split()) & {"nx-1", "nx-2", "nx-3"}
    second_ids = set(second.split()) & {"nx-1", "nx-2", "nx-3"}
    assert first_ids and second_ids and not (first_ids & second_ids), (first_ids, second_ids)
    out = []
    assert cli.run(["next"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    assert _lines(out) == ["next: nothing waiting for any"]


def test_next_routes_the_onion_names_to_tor(tmp_hub, hub_base):
    """The protocol's sentence: tor takes the .onion names, chrome takes the rest."""
    _enqueue(tmp_hub, "nx-onion", url="http://bangbt3uzcsoij4ek.onion/video/1")
    _enqueue(tmp_hub, "nx-clear", url="https://cdn.gff.network/p/x.mp4")
    out = []
    assert cli.run(["next", "tor"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    tor_line = "\n".join(_lines(out))
    assert "nx-onion" in tor_line, tor_line
    assert "nx-clear" not in tor_line, tor_line
    out = []
    assert cli.run(["next", "chrome"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    chrome_line = "\n".join(_lines(out))
    assert "nx-clear" in chrome_line, chrome_line


def test_next_refuses_a_batch_over_the_window_and_an_unknown_word(tmp_hub, hub_base):
    """The ceiling is the hub's, so the CLI says the rule instead of clamping."""
    _enqueue(tmp_hub, "nx-9")
    out = []
    assert cli.run(["next", "9"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_BAD_ARGS
    assert "178" in " ".join(out), out
    # Nothing was marked: the refusal happens before the request.
    assert tmp_hub.db.conn.execute(
        "SELECT COUNT(*) FROM items WHERE presentedAt IS NOT NULL").fetchone()[0] == 0
    out = []
    assert cli.run(["next", "crome"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_BAD_ARGS
    assert "not a browser" in " ".join(out), out


def test_next_calls_a_dead_hub_dead(tmp_hub, hub_base):
    _enqueue(tmp_hub, "nx-dead")
    out = []
    code = cli.run(["next"], base="http://127.0.0.1:1",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_NO_HUB
    assert _lines(out) == ["next: hub not listening"]


def test_next_says_when_a_stale_lease_came_back(tmp_hub, hub_base):
    """RT-LEASE: the row was handed to a browser that never opened it. The line has
    to say the queue emptied because a lease expired, not because work finished."""
    _enqueue(tmp_hub, "nx-lease")
    tmp_hub.db.mark_presented(["nx-lease"], when="2026-12-14T10:00:00Z")
    out = []
    assert cli.run(["next"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    text = "\n".join(_lines(out))
    assert "nx-lease" in text, text
    assert "1 lease expired" in text, text


# RT-REPLAY: `hub replay <itemId>` is the card that answers "what did the hub
# send, and how do I make it happen again?" -- which `tail` (what happened) and
# `attempts` (how many tries) both leave open, because /items/state answers the
# event shape and the event shape carries no route, no request stamp, no pageUrl.

def test_replay_prints_the_hop_the_page_and_a_pasteable_curl(tmp_hub, hub_base):
    """Control first: the stamps are on the row through the same calls a lane
    uses, so the card is reading the hub's memory rather than the CLI's."""
    _enqueue(tmp_hub, "rp-cli", url="https://cdn.gff.network/p/x.mp4")
    tmp_hub.db.update_item("rp-cli", route="socks5h://127.0.0.1:9150",
                           proxy="socks5h://127.0.0.1:9150", status="failed",
                           errorClass="expired-url", errorCode="410",
                           pageUrl="https://justthegays.tv/p6921/trending-recent")
    tmp_hub.db.stamp_request("rp-cli", {"User-Agent": "Mozilla/5.0 Chrome",
                                        "Referer": "https://justthegays.tv/p6921",
                                        "Cookie": "sid=not-printed"})
    out = []
    code = cli.run(["replay", "rp-cli"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    text = "\n".join(_lines(out))
    assert "replay rp-cli" in text and "failed" in text, text
    assert "expired-url/410" in text, text
    assert "tor:9150" in text, text
    assert "justthegays.tv/p6921" in text, text
    curl = [line for line in _lines(out) if "curl -L" in line]
    assert curl, text
    assert "-H 'User-Agent: Mozilla/5.0 Chrome'" in curl[0], curl[0]
    assert "-H 'Referer: https://justthegays.tv/p6921'" in curl[0], curl[0]
    assert "sid=not-printed" not in text, text
    assert "https://cdn.gff.network/p/x.mp4" in curl[0], curl[0]


def test_replay_says_when_a_row_predates_the_stamps(tmp_hub, hub_base):
    """A row the hub never stamped must read as unstamped, not as a hop or a
    request the hub did not make. RT-REPLAYWHY changed the wording, not the
    fact: measured 2026-12-16 on the live table (707 rows), only 214 carry a
    route stamp and 132 of the unstamped ones MOVED BYTES while postdating the
    first stamped row (2026-12-14T05:52:58Z) -- so "row predates RT-ROUTE" was a
    false cause for 132 cards, and the row's own date replaced it."""
    _enqueue(tmp_hub, "rp-old")
    out = []
    code = cli.run(["replay", "rp-old"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK
    text = "\n".join(_lines(out))
    assert "not stamped (row " in text, text
    assert "no request recorded (row " in text, text
    assert "predates RT-" not in text, text
    assert "page    none recorded" in text, text


def test_replay_exits_six_for_an_id_the_hub_does_not_have(tmp_hub, hub_base):
    """A stale console row or a typo is the operator's error, not the hub's."""
    out = []
    code = cli.run(["replay", "rp-never"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS
    assert "not in this hub" in " ".join(out), out


def test_replay_calls_a_dead_hub_dead_and_needs_an_id(tmp_hub, hub_base):
    out = []
    code = cli.run(["replay", "rp-x"], base="http://127.0.0.1:1",
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_NO_HUB
    assert _lines(out) == ["replay: hub not listening"]
    out = []
    code = cli.run(["replay"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS
    assert "usage: hub replay" in " ".join(out), out


def test_the_id_hub_tail_prints_is_the_id_hub_replay_takes(tmp_hub, hub_base):
    """RT-TAILID: the two verbs have to chain, or an id column is decoration.

    This is the control for the CLI chain: read an id off the terminal, hand it
    to `replay`, and get a card about the same row. Until this slice `hub tail`
    printed no id at all while both `attempts` and `replay` named it as the
    place to find one, so every chain ended in the console.
    """
    _enqueue(tmp_hub, "tail-chain", url="https://cdn.gff.network/p/chain.mp4")
    out = []
    assert cli.run(["tail"], base=hub_base, token=tmp_hub.config["token"],
                   out=out.append) == cli.EXIT_OK
    first_column = _lines(out)[0].split()[0]
    assert first_column == "tail-chain", out
    out = []
    assert cli.run(["replay", first_column], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append) == cli.EXIT_OK
    assert any("replay tail-chain" in line for line in _lines(out)), out


# RT-PULL: every hub route except the shell is bearer-gated and the token is in
# the OS credential store, so a bare shell could ASK the hub anything but TELL it
# nothing -- queueing a URL meant the extension or a browser tab. `hub pull` is
# the only write verb, and these pins are what make it safe to reach for at 2am.

def test_pull_demands_a_url_before_it_talks_to_the_hub(tmp_hub, hub_base):
    """No URL is not a question to ask a hub; it is a mistyped command."""
    out = []
    code = cli.run(["pull"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS
    assert "usage: hub pull" in " ".join(out), out
    assert tmp_hub.db.list_items() == [], "a usage error must not reach the hub"


def test_pull_queues_one_url_and_reports_the_name_the_hub_chose(tmp_hub, hub_base):
    """Control first: the hub answers the shell's read verbs, then the shell writes.

    The name is asserted on the hint rather than the URL slug because the whole
    point of the optional [name] argument is that the operator picks the stem --
    hub smart-naming from the URL is the fallback, not the answer.
    """
    control = []
    assert cli.run(["status"], base=hub_base, token=tmp_hub.config["token"],
                   out=control.append) == cli.EXIT_OK, control
    out = []
    code = cli.run(["pull", "https://cdn.test/seventeen-frames.mp4", "Pull One"],
                   base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    text = "\n".join(_lines(out))
    assert "queued item-" in text, text
    item_id = _lines(out)[0].split()[1]
    assert item_id.startswith("item-"), item_id
    stem_line = [line for line in _lines(out) if line.strip().startswith("as ")]
    assert stem_line, text
    assert "as Pull One.mp4" in stem_line[0], stem_line[0]
    assert "seventeen" not in stem_line[0], stem_line[0]
    assert "named from the URL" not in text, text
    row = tmp_hub.db.get_item(item_id)
    assert row is not None, text
    assert row["url"] == "https://cdn.test/seventeen-frames.mp4", row
    assert row["status"] == "queued", row
    assert row["lane"] == "server-safe", row
    assert row["finalName"].lower().endswith(".mp4"), row
    job = tmp_hub.db.get_job(row["jobId"])
    assert job["source"] == "cli", job
    # RT-PULLROOT: downloadRoot must stay unset. The hub reads it as a SUBDIR of
    # its own root, so naming it here invented a second-level folder and stopped
    # jobs._subdir_for() from dropping a proxied item into Tor/. Measured live:
    # the first CLI pull landed in A:\Downloads\Ablierated\Downloads\.
    assert job["downloadRoot"] is None, job


def test_pull_without_a_name_says_where_the_stem_came_from(tmp_hub, hub_base):
    """The hub still names the file; the verb has to admit it guessed."""
    out = []
    code = cli.run(["pull", "https://cdn.test/bare-specimen.mp4"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    text = "\n".join(_lines(out))
    assert "named from the URL" in text, text
    item_id = _lines(out)[0].split()[1]
    row = tmp_hub.db.get_item(item_id)
    assert row is not None, text
    # The claim is only that the stem came from the URL and not from the
    # itemId fallback; how slug_from_url reshapes it is disk.py's business.
    assert row["finalName"].lower().endswith(".mp4"), row
    assert "item-" not in row["finalName"], row


def test_pull_refuses_a_non_http_scheme_without_writing(tmp_hub, hub_base):
    """Control first so "no row appeared" means something: enqueue one by hand."""
    _enqueue(tmp_hub, "pull-control")
    out = []
    code = cli.run(["pull", "ftp://cdn.test/lost.mp3"], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_BAD_ARGS, out
    assert "not an http(s) URL" in " ".join(out), out
    assert [r["itemId"] for r in tmp_hub.db.list_items()] == ["pull-control"], out


def test_pull_says_the_hub_is_not_listening(hub_base):
    """A dead hub and a refused token are different exits because they are fixes."""
    out = []
    code = cli.run(["pull", "https://cdn.test/dead-hub.mp4"], base="http://127.0.0.1:1",
                   token="tok", out=out.append)
    assert code == cli.EXIT_NO_HUB
    assert _lines(out) == ["hub: not listening"], out


# RT-TAILTOTAL: the tail printed one number whenever the origin never declared
# a size, so a 106 MB pull in flight looked identical to a finished 106 MB file.
# Measured 2026-12-16 on the live table: 485 of 608 rows have no bytesTotal, so
# the ambiguous shape was the normal one. The console got RT-UNKNOWNBAR's
# indeterminate sweep bar; this is the same admission in the terminal.

@pytest.mark.parametrize("done,total,expected", [
    (0, None, "0 B"),                 # not started is not an unknown size
    (99, None, "99 B/?"),             # a row that moved a little with no total
    (106100000, None, "101.2 MB/?"),  # the case that was being misread
    (1500000, 1500000, "1.4 MB/1.4 MB"),
    (0, 200000000, "0 B/190.7 MB"),   # declared total, nothing pulled yet
    (None, None, "0 B"),
    ("4096", None, "4.0 KB/?"),
])
def test_the_size_column_says_when_the_origin_never_declared_a_size(done, total, expected):
    assert cli._size_column(done, total) == expected


def test_tail_marks_a_pull_that_has_no_denominator(tmp_hub, hub_base):
    """Control first: two rows, same bytes pulled, only one with a declared total.

    The pair is the point. If both lines print the same shape the column is
    lying again, whatever the single-row test says.
    """
    _enqueue(tmp_hub, "unk-1")
    _enqueue(tmp_hub, "unk-2")
    tmp_hub.db.update_item("unk-1", status="downloading", bytesDone=106100000,
                           bytesTotal=None)
    tmp_hub.db.update_item("unk-2", status="downloading", bytesDone=106100000,
                           bytesTotal=200000000)
    out = []
    code = cli.run(["tail"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    lines = _lines(out)
    unknown = [line for line in lines if line.startswith("unk-1")]
    known = [line for line in lines if line.startswith("unk-2")]
    assert unknown and known, lines
    assert "101.2 MB/?" in unknown[0], unknown[0]
    assert "101.2 MB/190.7 MB" in known[0], known[0]
    # A queued row that never started must not pick up the unknown mark.
    _enqueue(tmp_hub, "unk-3")
    out = []
    cli.run(["tail"], base=hub_base, token=tmp_hub.config["token"], out=out.append)
    fresh = [line for line in _lines(out) if line.startswith("unk-3")]
    assert fresh and "0 B" in fresh[0] and "/?" not in fresh[0], fresh


# RT-CLIGUARD: `python -m hub.cli` was import-only -- no main(), no
# `if __name__ == "__main__"` -- so it printed nothing and exited 0. A status
# tool that answers silence with success reads as "the hub said empty", which is
# how a broken route becomes an operator's wrong conclusion. These four pin both
# the entry point existing (the subprocess arms, which no in-process call can
# prove) and `help` costing no request at all.
def _cli_module(*args):
    """Run the module as a script from the package's parent directory."""
    root = Path(cli.__file__).resolve().parents[1]
    return subprocess.run([sys.executable, "-m", "hub.cli", *args],
                          cwd=str(root), capture_output=True, text=True, timeout=120)


def test_the_cli_module_answers_when_run_as_a_script():
    proc = _cli_module("help")
    assert proc.returncode == cli.EXIT_OK, proc
    # Control: the guard fires at all -- at HEAD this was 0 bytes of stdout.
    assert proc.stdout.strip(), proc
    for verb in cli.VERBS:
        assert verb in proc.stdout, proc.stdout


def test_an_unknown_word_run_as_a_script_exits_six_loudly():
    proc = _cli_module("bogusword")
    joined = proc.stdout + proc.stderr
    assert proc.returncode == cli.EXIT_BAD_ARGS, (proc.returncode, joined)
    assert "unknown verb" in joined, joined


def test_main_forwards_its_argv_to_run(monkeypatch):
    seen = {}

    def fake_run(argv, **kwargs):
        seen["argv"] = argv
        seen["kwargs"] = kwargs
        return cli.EXIT_OK

    monkeypatch.setattr(cli, "run", fake_run)
    assert cli.main(["tail", "5"]) == cli.EXIT_OK
    assert seen["argv"] == ["tail", "5"]
    assert seen["kwargs"].get("out") is print


def test_help_answers_without_asking_the_hub(monkeypatch):
    def boom(argv, **kwargs):
        raise AssertionError("help must not spend a request")

    monkeypatch.setattr(cli, "run", boom)
    out = []
    assert cli.main(["--help"], out=out.append) == cli.EXIT_OK
    joined = " ".join(out)
    for verb in cli.VERBS:
        assert verb in joined, joined

# RT-DOCVERBS: the module docstring had drifted from the code it describes --
# "Six verbs, all resolving the token themselves. Five are read-only; `next`
# writes" while VERBS held 12 entries and FOUR verbs POST (the call sites are
# /next, /api/prune, /enqueue, plus /api/names/fix built at runtime as `query`),
# and it promised `curl /health` returns 401 when the hub answers 403
# `bad-token` for a bad host, origin, token or nonce alike (app.py:331,354,385).
# A lying docstring is worse than a missing one at 2am, so these make the prose
# fail a test instead of fail an expectation. Written without regex escapes: this
# file is the one place a stray backslash turns into a line-ending argument.
_NUMERALS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
             "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11,
             "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
             "sixteen": 16, "seventeen": 17}
# The map has to grow with the docstring, and a missing numeral returns None rather
# than a wrong number - which is why RT-PROBE's fourteenth verb failed here instead of
# passing on a stale count. RT-CLIRETRY adds the fifteenth (and with it the fifth
# writer), so the map grows again rather than the count going unproven. RT-TINYSUSPECT
# adds the sixteenth (`suspect`, a reader, so the writer count stays six).


def _post_call_targets():
    """Every `post(base, token, ...)` call site in cli.py, as its path argument.

    The fourth writer builds its path at runtime (`/api/names/fix?dryRun=1` held
    in `query`), so counting quoted literals alone reads 3 and disagrees with the
    docstring's "four POST" -- which is the drift this test exists to catch.
    """
    source = Path(cli.__file__).read_text(encoding="utf-8")
    targets = []
    for chunk in source.split("post(base, token, ")[1:]:
        targets.append(chunk.splitlines()[0].split(",")[0].strip().strip('"'))
    return targets


def _stated_count(doc, noun):
    """The numeral word the docstring puts directly in front of `noun`."""
    for word, value in _NUMERALS.items():
        if (word + " " + noun) in doc or (word.capitalize() + " " + noun) in doc:
            return value
    return None


def test_every_verb_is_listed_in_the_module_docstring():
    doc = cli.__doc__ or ""
    # Control: this is the module's own docstring, not an empty string.
    assert len(doc) > 500, len(doc)
    missing = [verb for verb in cli.VERBS if ("hub " + verb + " ") not in doc]
    assert not missing, missing


def test_the_documented_verb_count_is_the_real_count():
    doc = cli.__doc__ or ""
    stated = _stated_count(doc, "verbs")
    assert stated == len(cli.VERBS), (stated, len(cli.VERBS))


def test_the_documented_writer_count_matches_the_post_calls_in_source():
    targets = _post_call_targets()
    # RT-CLIRETRY is the fifth writer (`/api/retry`), which is why the docstring
    # says "five POST" and names next, prune, retry, names fix and pull.
    # RT-LANERESET is the sixth (`/lane-reset`), so the docstring says "six POST"
    # and names the lane ledger's release alongside them.
    assert sorted(targets) == ["/api/prune", "/api/retry", "/enqueue",
                               "/lane-reset", "/next", "query"], targets
    doc = cli.__doc__ or ""
    stated = _stated_count(doc, "POST")
    assert stated == len(targets), (stated, targets)
