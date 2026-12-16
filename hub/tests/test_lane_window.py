"""RT-LANEWINDOW: `hub lanes` stopped after one host and let that read as the whole ledger.

`hub lanes` with no argument has no host index to ask, so it takes its hosts from the
newest rows — the right rule, and the reason it is bounded is the same reason it can
lie: those rows can be one burst. Measured live 2026-12-16 on hub c90c36647563, the
newest 80 rows of `/api/jobs` held **ONE** distinct host, so the answer was two lanes on
one host and silence, while the same minute's ledger held **49 records over 37 hosts**
and **15 of its 16 demotions** sat on hosts the answer never mentioned
(`video-nss.xhcdn.com 46fail`, `127.0.0.1 41fail`, two `.onion` at 31 and 22). Nothing
on the line said the list was a sample, so the operator could only over-trust it.

Fix: the under-filled window is the CLI's own fact, so it prints one pointer line,
naming how many hosts it found, how many rows it read, and the verb that asks the whole
ledger (`hub lanes census`, which RT-LANECENSUSBASE made work on this hub). A window
that fills the limit says nothing — there is no silence to explain there.

Control rule: the positive control is a window that fills the limit (6 distinct hosts in
the newest rows), which must print NO pointer; the burst arm is only allowed to claim
the pointer because the control shows the line moves with the corpus, not with the CLI.
"""

import pytest

from hub import cli


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _enqueue(tmp_hub, item_id, url):
    tmp_hub.app.state.worker_stop.set()   # queued rows must not walk out mid-test
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}", "items": [{"itemId": item_id, "url": url}]})
    assert response.status_code == 200, response.text


def _seed_hosts(tmp_hub, counts):
    """One row per host, `counts` = {host: rows}; newest is the last host added."""
    index = 0
    for host, rows in counts.items():
        for _ in range(rows):
            index += 1
            _enqueue(tmp_hub, f"lw-{index:03d}", f"https://{host}/v{index}.mp4")


def _run(tmp_hub, hub_base, *argv):
    lines = []
    code = cli.run(list(argv), base=hub_base, token=tmp_hub.config["token"],
                   out=lines.append)
    return code, lines


def _pointers(lines):
    return [line for line in lines if "hosts listed are the" in line]


# ---------------------------------------------------------------- control


def test_control_a_full_window_prints_no_pointer(tmp_hub, hub_base):
    """Six distinct hosts found = the limit, so the list is what it was asked for."""
    _seed_hosts(tmp_hub, {f"h{i}.test": 1 for i in range(1, 8)})   # 7 hosts
    code, out = _run(tmp_hub, hub_base, "lanes")
    assert code == cli.EXIT_OK, out
    assert not _pointers(out), out
    asked = [line for line in out if line.endswith(": no lane memory yet")]
    assert len(asked) == cli.NEWEST_HOSTS_LIMIT, (asked, out)


# ---------------------------------------------------------------- the pointer


def test_a_one_host_burst_says_the_window_was_crowded(tmp_hub, hub_base):
    """The live shape: one host across the newest rows must not read as the ledger."""
    _seed_hosts(tmp_hub, {"burst.test": 4, "other.test": 1})
    code, out = _run(tmp_hub, hub_base, "lanes")
    assert code == cli.EXIT_OK, out
    pointers = _pointers(out)
    assert len(pointers) == 1, out                    # once, never twice
    text = pointers[0]
    assert "2 host(s) found in the newest 80 rows" in text, text
    assert "hub lanes census" in text, text
    assert "burst.test" in "".join(out), out


def test_the_boundary_of_the_window_is_the_limit(tmp_hub, hub_base):
    """Five hosts found under a limit of six is a pointer; six is not."""
    _seed_hosts(tmp_hub, {f"b{i}.test": 1 for i in range(1, 6)})   # 5 hosts
    code, out = _run(tmp_hub, hub_base, "lanes")
    assert code == cli.EXIT_OK, out
    assert len(_pointers(out)) == 1, out
    assert "5 host(s) found" in _pointers(out)[0], out

    _enqueue(tmp_hub, "lw-boundary", "https://b6.test/v.mp4")      # now 6
    code, out = _run(tmp_hub, hub_base, "lanes")
    assert code == cli.EXIT_OK, out
    assert not _pointers(out), out


def test_a_named_host_never_gets_the_window_line(tmp_hub, hub_base):
    """The operator chose the host, so the sample rule does not apply to the answer."""
    _seed_hosts(tmp_hub, {"named.test": 1})
    code, out = _run(tmp_hub, hub_base, "lanes", "named.test")
    assert code == cli.EXIT_OK, out
    assert not _pointers(out), out
    assert any(line.startswith("named.test:") or line.startswith("named.test ")
               for line in out), out


def test_an_empty_table_keeps_its_own_sentence(tmp_hub, hub_base):
    """Nothing queued is a different answer from a crowded window - no pointer on top."""
    code, out = _run(tmp_hub, hub_base, "lanes")
    assert code == cli.EXIT_OK, out
    assert not _pointers(out), out
    assert any("nothing in the queue to ask about" in line for line in out), out
