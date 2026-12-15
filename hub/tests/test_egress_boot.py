"""RT-HARDEN: hidden_pull was a promise the boot path only mentioned.

Read off the live config.json and the live process 2026-12-15: config carries
`socks_proxy: 127.0.0.1:9055` and `hidden_pull: true`, and `hub status` answers
`egress ... 127.0.0.1:9055 (hidden) hidden_pull` — but nothing enforced either half
of it. With hidden_pull on and no exit named, boot printed a warning and served
anyway, which is not a slower download but the home line carrying every clearnet
byte — the exact leak the flag exists to prevent. And an ABL_HUB_DIRECT_FALLBACK=1
in the environment re-opened the direct hop that `_attempts_for` had already
defaulted off, so a Cloudflare 403 on any item could take the second hop outside
the exit while the console still said "hidden".

The exit probe is deliberately a WARNING and not a second refusal: an absent
socks_proxy is a config contradiction only the operator can fix, while a daemon
that is still building its first circuit at logon is transient, and refusing boot
would take the queue, the console and the queue's 1252 rows down with a dead Tor.
"""

import pytest
from hub import __main__ as boot
from hub import egress


def _environ(**flags):
    env = {}
    for name, value in flags.items():
        env[getattr(egress, name + "_ENV")] = value
    return env


# ------------------------------------------------------- the hidden_pull policy


def test_control_hidden_pull_off_leaves_everything_alone(capsys):
    """No promise made, none enforced: no refusal, no pin, no printed line — even
    with no exit configured, which is the clearnet-on-the-home-line default."""
    env = _environ()
    assert boot.hidden_pull_guard({}, env) == []
    assert capsys.readouterr().out == ""


def test_hidden_pull_without_an_exit_refuses_to_boot():
    """The leak. Before this it was a warning line nobody read and a hub serving
    clearnet on the home line."""
    with pytest.raises(SystemExit) as refused:
        boot.hidden_pull_guard({}, _environ(HIDDEN="1"))
    text = str(refused.value)
    assert "socks_proxy" in text
    assert 'hidden_pull": false' in text, text


def test_an_exit_named_in_config_is_enough(capsys):
    cfg = {"socks_proxy": "127.0.0.1:9055"}
    assert boot.hidden_pull_guard(cfg, _environ(HIDDEN="1")) == []


def test_an_exit_named_only_in_the_environment_is_enough():
    """The lane's own fallback is ABL_HUB_SOCKS_PROXY, so honouring config alone
    would refuse a hub that is actually routed."""
    env = _environ(HIDDEN="1", SOCKS="127.0.0.1:9050")
    assert boot.hidden_pull_guard({}, env) == []


def test_hidden_pull_pins_the_direct_hop_off(capsys):
    """The quieter leak: hidden_pull already defaults the hop off, and the knob
    could re-open it. hidden_pull wins, and says so in the one line."""
    env = _environ(HIDDEN="1", FALLBACK="1")
    env[egress.SOCKS_ENV] = "127.0.0.1:9055"
    lines = boot.hidden_pull_guard({}, env)
    assert len(lines) == 1, lines
    assert "ABL_HUB_DIRECT_FALLBACK pinned to 0" in lines[0]
    assert env[egress.FALLBACK_ENV] == "0"


def test_a_hop_already_off_is_left_alone_and_silent():
    env = _environ(HIDDEN="1", FALLBACK="0", SOCKS="127.0.0.1:9055")
    assert boot.hidden_pull_guard({}, env) == []
    assert env[egress.FALLBACK_ENV] == "0"


def test_the_pin_does_not_fire_when_hidden_pull_is_off():
    """Falsifier for the guard's scope: the knob is free when no promise was made."""
    env = _environ(FALLBACK="1")
    assert boot.hidden_pull_guard({}, env) == []
    assert env[egress.FALLBACK_ENV] == "1"


@pytest.mark.parametrize("word", ["1", "true", "YES", "on"])
def test_the_true_words_are_egress_own_not_a_copy(monkeypatch, word):
    """hub.egress owns the word sets precisely so the boot path cannot have a
    narrower list than the lanes; hidden_pull=on must mean hidden_pull=on."""
    env = _environ(HIDDEN=word, SOCKS="127.0.0.1:9055", FALLBACK="yes")
    lines = boot.hidden_pull_guard({}, env)
    assert lines, word
    assert env[egress.FALLBACK_ENV] == "0"


# ------------------------------------------------------------- the exit probe


def test_control_the_probe_really_touches_the_socket():
    """Nothing listens on port 1, so a probe that skipped the network would pass
    this the wrong way round — it must raise, and quickly."""
    with pytest.raises(Exception) as refused:
        boot._socks_probe("127.0.0.1:1", timeout=2.0)
    assert refused.type is not SystemExit


def test_a_live_exit_answers_with_one_line(monkeypatch):
    monkeypatch.setattr(boot, "_socks_probe",
                        lambda addr, timeout=20.0: "HTTP/1.0 200 OK")
    line = boot._egress_selftest("127.0.0.1:9055")
    assert "egress self-test" in line
    assert "127.0.0.1:9055" in line
    assert "circuit live" in line


def test_a_dead_exit_warns_and_boots_anyway(monkeypatch):
    """The decision this file exists to record. A daemon that is down (or still
    booting) must not take the hub with it: the line names the hop and points at
    the class every item will file until it recovers."""
    def dead(addr, timeout=20.0):
        raise OSError(10061, "No connection could be made because the target machine "
                             "actively refused it")

    monkeypatch.setattr(boot, "_socks_probe", dead)
    line = boot._egress_selftest("127.0.0.1:9050")
    assert line.startswith("[hub] WARNING"), line
    assert "127.0.0.1:9050" in line
    assert "proxy-down" in line


# --------------------------------------------------------------- config audit


def test_control_the_config_hash_is_recorded_once(tmp_hub, capsys):
    cfg = {"socks_proxy": "127.0.0.1:9055", "hidden_pull": True,
           "direct_fallback": False, "port": 18790}
    boot._config_hash_check(tmp_hub.db, cfg)
    out = capsys.readouterr().out
    assert "egress config hash recorded" in out, out
    assert tmp_hub.db.config_get("egress_config_hash")


def test_a_flipped_egress_knob_is_announced(tmp_hub, capsys):
    """The ACL locks config.json, but a local admin can still edit it. The point of
    the hash is to make the edit findable in the boot log without diffing by hand."""
    cfg = {"socks_proxy": "127.0.0.1:9055", "hidden_pull": True,
           "direct_fallback": False, "port": 18790}
    boot._config_hash_check(tmp_hub.db, cfg)
    capsys.readouterr()
    boot._config_hash_check(tmp_hub.db, cfg)
    assert "(unchanged)" in capsys.readouterr().out
    moved = dict(cfg, socks_proxy="127.0.0.1:9150")
    boot._config_hash_check(tmp_hub.db, moved)
    out = capsys.readouterr().out
    assert "CONFIG CHANGED" in out, out
    assert "9150" in out, out


def test_widepipe_is_in_the_egress_hash(tmp_hub, capsys):
    """RT-EGRESS-TRUTH: widepipe decides whether bytes leave through a socket the
    hub owns at all — the engine and its segment fetcher are unproxied — so turning
    the DRM lane on is an egress change even though no proxy string moves. Measured
    while adding it: config.json said enabled=false / engines={} while 15 rows
    carried route='engine', so the knob had been moving unobserved."""
    cfg = {"socks_proxy": "127.0.0.1:9055", "hidden_pull": True,
           "direct_fallback": False, "port": 18790,
           "widepipe": {"enabled": False, "engines": {}}}
    boot._config_hash_check(tmp_hub.db, cfg)
    capsys.readouterr()
    drm = dict(cfg, widepipe={"enabled": True,
                              "engines": {"cdn.test": {"provider": "clearkey"}}})
    boot._config_hash_check(tmp_hub.db, drm)
    out = capsys.readouterr().out
    assert "CONFIG CHANGED" in out, out
    assert "widepipe=True/1 engines" in out, out


def test_the_audit_never_blocks_boot(tmp_hub, capsys):
    """It writes to hub.db on the boot path; a db that will not take it must cost a
    line on stderr and nothing else."""
    def boom(*args, **kwargs):
        raise RuntimeError("table config is locked")

    tmp_hub.db.config_get = boom
    boot._config_hash_check(tmp_hub.db, {"socks_proxy": "127.0.0.1:9055"})
    captured = capsys.readouterr()
    assert "config-hash check skipped" in captured.err, captured.err
    assert captured.out == ""
