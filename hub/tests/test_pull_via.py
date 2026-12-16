"""RT-PULLVIA: `hub pull` could name neither the exit a URL would ride nor the folder
it would land in.

Two measured facts drove this. (1) `ItemInput.proxy` exists, `_effective_proxy` lets the
item's own proxy win, and `_subdir_for` drops any proxied item into `Tor/` — but the only
way to put a proxy on a CLI-pulled row was to edit the hub's environment and restart it,
which is the opposite of "one URL down the Tor exit". (2) the reply line said `into the
library root` unconditionally, while RT-PROXYCOL had already made that false on a
hidden-pull hub: those rows land in `Tor/`, so the CLI stated as fact the one thing the
operator could not see without opening a folder.

The fix keeps the hub as the only source of routing truth: `--tor` asks the hub for its
own exit (`/health` → `egress.socksProxy`, RT-POSTURE) rather than guessing 9055 on a
machine that also runs 9150 and 19050, and the landing folder is read back from the
`partPath` the enqueue answer now carries.
"""

import pytest

from hub import cli, egress


def _lines(out):
    return [str(line) for line in out if str(line).strip()]


def _text(out):
    return "\n".join(_lines(out))


def _run(tmp_hub, hub_base, *argv):
    out = []
    code = cli.run(["pull", *argv], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    return code, out


def _item_id(out):
    return _lines(out)[0].split()[1]


def _enqueue_control(tmp_hub, item_id="via-empty-control"):
    """A row the refusal arms must not disturb. "Nothing was queued" is checked as an
    unchanged population, which is a stronger claim than "the table is empty"."""
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    return item_id


@pytest.fixture(autouse=True)
def _no_inherited_exit(monkeypatch):
    """Control the environment the posture reads, not the operator's.

    `egress.posture()` reads os.environ at call time and the fixture hub runs in this
    process, so a developer shell that exports ABL_HUB_SOCKS_PROXY would otherwise make
    the no-exit arms pass or fail by accident of the machine.
    """
    monkeypatch.delenv(egress.SOCKS_ENV, raising=False)
    monkeypatch.delenv(egress.HIDDEN_ENV, raising=False)


@pytest.fixture
def hub_base(tmp_hub):
    """The address the CLI is pointed at (the shape every CLI test file builds), with
    the worker pool stopped: these arms read a row the moment it is queued, and a live
    worker pulling a fictional URL would change its status mid-assertion."""
    tmp_hub.app.state.worker_stop.set()
    return f"http://127.0.0.1:{tmp_hub.port}"


def test_a_plain_pull_reports_the_folder_the_hub_chose(tmp_hub, hub_base, monkeypatch):
    """Control first: with no exit in the hub and none named, the row is unproxied and
    the reply quotes a real folder rather than the old fixed phrase."""
    control = []
    assert cli.run(["status"], base=hub_base, token=tmp_hub.config["token"],
                   out=control.append) == cli.EXIT_OK, control
    code, out = _run(tmp_hub, hub_base, "https://cdn.test/via-control.mp4", "Via Control")
    assert code == cli.EXIT_OK, out
    row = tmp_hub.db.get_item(_item_id(out))
    assert row["proxy"] is None, row
    assert row["partPath"], row
    text = _text(out)
    assert "into the library root" not in text, text
    assert f"into {tmp_hub.config['root_dir']}" in text.replace("\\\\", "\\"), text


def test_pull_via_names_the_exit_and_the_hub_moves_the_file(tmp_hub, hub_base):
    """The item's proxy wins over the hub's absence of one (jobs._effective_proxy), and
    placement follows it — the folder in the reply is the hub's decision, proven on the
    row, not the CLI's claim."""
    code, out = _run(tmp_hub, hub_base, "--via", "127.0.0.1:9055",
                     "https://cdn.test/via-explicit.mp4", "Via Explicit")
    assert code == cli.EXIT_OK, out
    row = tmp_hub.db.get_item(_item_id(out))
    assert row["proxy"] == "127.0.0.1:9055", row
    # disk.part_path() is <dir>/<finalName> + ".part", so the folder — not the suffix —
    # is the fact under test.
    assert row["partPath"].replace("/", "\\").endswith("\\Tor\\Via Explicit.mp4.part"), row
    text = _text(out)
    assert "via 127.0.0.1:9055" in text, text
    assert "named by you" in text, text


def test_pull_tor_asks_the_hub_for_its_exit_instead_of_guessing(tmp_hub, hub_base,
                                                                monkeypatch):
    """The falsifier for a hard-coded 9055: the hub is told its exit is 19050 (a port the
    CLI has never heard of) and the queued row must carry that value verbatim."""
    monkeypatch.setenv(egress.SOCKS_ENV, "127.0.0.1:19050")
    code, out = _run(tmp_hub, hub_base, "--tor", "https://cdn.test/via-tor.mp4", "Via Tor")
    assert code == cli.EXIT_OK, out
    row = tmp_hub.db.get_item(_item_id(out))
    assert row["proxy"] == "127.0.0.1:19050", row
    text = _text(out)
    assert "via 127.0.0.1:19050 (the hub's own exit)" in text, text
    assert "9055" not in text, text


def test_pull_tor_refuses_when_the_hub_has_no_exit_and_queues_nothing(tmp_hub, hub_base):
    """--tor is an IP-hygiene request, so a hub with no exit must not quietly produce a
    clearnet row that the reply called a Tor pull."""
    _enqueue_control(tmp_hub)
    code, out = _run(tmp_hub, hub_base, "--tor", "https://cdn.test/via-empty.mp4")
    assert code == cli.EXIT_BAD_ARGS, out
    text = _text(out)
    assert "nothing was queued" in text, text
    assert egress.SOCKS_ENV in text, text
    assert [r["itemId"] for r in tmp_hub.db.list_items()] == ["via-empty-control"]


def test_pull_tor_names_an_old_hub_that_reports_no_egress(tmp_hub, hub_base, monkeypatch):
    """An older /health has no `egress` key at all. The honest answer is 'restart it',
    not a refusal that blames the operator's configuration."""
    monkeypatch.setattr(cli, "get", lambda base, token, path: (200, {"status": "ok"}))
    code, out = _run(tmp_hub, hub_base, "--tor", "https://cdn.test/via-old.mp4")
    assert code == cli.EXIT_NO_HUB, out
    assert "restart it" in _text(out), out


def test_pull_flags_may_follow_the_url_and_a_bare_word_is_still_a_stem(tmp_hub,
                                                                      hub_base,
                                                                      monkeypatch):
    """`--tor` after the URL is the shape that gets typed. And a bare `tor` must stay a
    file stem: only `--`-prefixed words are flags, or `hub pull <url> tor` would name a
    file by accident."""
    monkeypatch.setenv(egress.SOCKS_ENV, "127.0.0.1:9055")
    code, out = _run(tmp_hub, hub_base, "https://cdn.test/via-after.mp4", "My", "Name",
                     "--tor")
    assert code == cli.EXIT_OK, out
    row = tmp_hub.db.get_item(_item_id(out))
    assert row["proxy"] == "127.0.0.1:9055", row
    assert row["finalName"] == "My Name.mp4", row


def test_pull_rejects_a_dangling_via_and_an_unknown_flag(tmp_hub, hub_base):
    _enqueue_control(tmp_hub)
    dangling, first = _run(tmp_hub, hub_base, "https://cdn.test/a.mp4", "--via")
    assert dangling == cli.EXIT_BAD_ARGS, first
    assert "--via needs a value" in _text(first), first
    unknown, second = _run(tmp_hub, hub_base, "--tore", "https://cdn.test/b.mp4")
    assert unknown == cli.EXIT_BAD_ARGS, second
    assert "unknown flag --tore" in _text(second), second
    assert [r["itemId"] for r in tmp_hub.db.list_items()] == ["via-empty-control"]


def test_pull_usage_survives_a_help_flag_after_the_verb(tmp_hub, hub_base):
    """`hub pull -h` used to be read as a URL and refused for having no scheme; the help
    word is answered, and the usage line keeps the prefix the other pull tests match."""
    code, out = _run(tmp_hub, hub_base, "-h")
    assert code == cli.EXIT_OK, out
    assert "usage: hub pull" in _text(out), out
    assert not tmp_hub.db.list_items()


def test_the_enqueue_answer_carries_the_landing_path(tmp_hub):
    """Wire pin, both branches: a fresh enqueue and its duplicate replay must both answer
    with partPath, because the CLI repeats the folder instead of asserting it."""
    fresh = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-via-wire", "items": [{"itemId": "item-via-wire",
                                            "url": "https://cdn.test/wire.mp4",
                                            "proxy": "127.0.0.1:9055"}]})
    assert fresh.status_code == 200, fresh.text
    body = fresh.json()
    assert body["duplicate"] is False, body
    assert body["items"][0]["partPath"], body
    again = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-via-wire", "items": [{"itemId": "item-via-wire",
                                            "url": "https://cdn.test/wire.mp4"}]})
    assert again.status_code == 200, again.text
    replay = again.json()
    assert replay["duplicate"] is True, replay
    assert replay["items"][0]["partPath"], replay


def test_the_exit_variable_the_cli_names_is_the_one_the_hub_reads():
    """Drift pin: the refusal sentence quotes an environment variable by name, so the
    name it quotes is checked against the module that actually reads it. A rename in
    `egress.py` would otherwise leave the CLI pointing at a variable nobody sets."""
    source = open(cli.__file__, encoding="utf-8").read()
    assert egress.SOCKS_ENV in source
    assert "ABL_HUB_SOCKS_PROXY" in source
