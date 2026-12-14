"""RT-POSTURE: the hub's egress config has to be readable after boot, not just during it.

Measured while writing it: this machine's config.json carries socks_proxy
127.0.0.1:9055 and hidden_pull true, 9055 is OPEN while 9050 and 9150 are closed,
and every one of the 420 completed rows carries proxy=NULL with proxyBypassed=0 — a
row that cannot distinguish "the exit served it" from "no exit was configured". The
pending V16 `route` column fixes that for new rows (lane2's `_route_name` keeps the
proxy URL verbatim); what nothing answered was the question about the NEXT item,
because boot_server prints the posture once and then lets it go.
"""

import os

import pytest
from hub import cli
from hub import egress
from hub.lanes import lane2_direct


# ------------------------------------------------------------- normalisation


def test_socks_url_normalises_the_way_the_lane_does():
    assert egress.socks_url("127.0.0.1:9055") == "socks5h://127.0.0.1:9055"
    assert egress.socks_url("  socks5://10.0.0.1:1080 ") == "socks5://10.0.0.1:1080"
    # Empty is empty. Turning nothing into a URL would invent an exit.
    assert egress.socks_url("") == ""
    assert egress.socks_url("   ") == ""


@pytest.mark.parametrize("word,expected", [
    ("1", True), ("true", True), ("YES", True), ("on", True),
    ("0", False), ("false", False), ("off", False), ("nonsense", False)])
def test_the_flag_parser_does_not_drift_from_the_lanes(monkeypatch, word, expected):
    """Two parsers for the same three environment variables is how posture starts
    lying about the network, so the word sets are pinned against lane2's own."""
    monkeypatch.setenv(egress.HIDDEN_ENV, word)
    assert egress._flag(os.environ, egress.HIDDEN_ENV) is expected
    assert lane2_direct._env_flag(egress.HIDDEN_ENV) is expected


# ------------------------------------------------------------------ posture table


def test_control_no_socks_and_no_hidden_pull_leaves_the_home_line():
    body = egress.posture({})
    assert body["socksProxy"] == "" and body["socksUrl"] == ""
    assert body["hiddenPull"] is False
    assert body["clearnet"] == "home line"
    # A .onion URL with no proxy is not "home" — a bare resolver cannot name it.
    assert body["onion"] == "unreachable"
    assert body["ipExposed"] is True
    # lane2's `_attempts_for` defaults the leak ON when hidden pull is off.
    assert body["directFallback"] is True


def test_an_exit_without_hidden_pull_still_sends_clearnet_home():
    """The half-configured state, and the one most likely to fool an operator:
    a SOCKS proxy is set, so the config LOOKS hidden, but hidden_pull is off and
    `_proxies_for` returns None for every clearnet name."""
    body = egress.posture({egress.SOCKS_ENV: "127.0.0.1:9055"})
    assert body["socksUrl"] == "socks5h://127.0.0.1:9055"
    assert body["clearnet"] == "home line" and body["ipExposed"] is True
    # ...while onion does ride it.
    assert body["onion"] == "exit"


def test_hidden_pull_with_an_exit_is_the_only_hidden_state():
    body = egress.posture({egress.SOCKS_ENV: "127.0.0.1:9055",
                           egress.HIDDEN_ENV: "1"})
    assert body["hiddenPull"] is True and body["ipExposed"] is False
    assert body["clearnet"] == "exit" and body["onion"] == "exit"
    # And hidden pull flips the direct fallback off by default: the direct hop is
    # a disclosure there, not a retry.
    assert body["directFallback"] is False


def test_direct_fallback_can_be_forced_back_on():
    body = egress.posture({egress.SOCKS_ENV: "127.0.0.1:9055",
                           egress.HIDDEN_ENV: "1",
                           egress.FALLBACK_ENV: "1"})
    assert body["directFallback"] is True
    # ...and explicitly off with hidden pull off, which lane2 honours as
    # "refuse the leak instead of taking it".
    strict = egress.posture({egress.SOCKS_ENV: "127.0.0.1:9055",
                             egress.FALLBACK_ENV: "0"})
    assert strict["directFallback"] is False


def test_hidden_pull_without_an_exit_is_the_startup_warning_case():
    """boot_server prints a WARNING for exactly this. posture() must report it the
    same way rather than optimistically saying 'exit'."""
    body = egress.posture({egress.HIDDEN_ENV: "1"})
    assert body["clearnet"] == "home line" and body["ipExposed"] is True
    assert body["onion"] == "unreachable"


# ---------------------------------------------------------------------- routes


def test_control_health_shape_is_untouched(tmp_hub):
    body = tmp_hub.client.get("/health").json()
    for key in ("status", "version", "uptime", "port", "instance",
                "deprecatedEventTokenUses"):
        assert key in body, key


def test_health_carries_the_posture(tmp_hub, monkeypatch):
    monkeypatch.setenv(egress.SOCKS_ENV, "127.0.0.1:9055")
    monkeypatch.setenv(egress.HIDDEN_ENV, "1")
    body = tmp_hub.client.get("/health").json()
    assert body["egress"]["socksProxy"] == "127.0.0.1:9055"
    assert body["egress"]["ipExposed"] is False
    assert body["egress"]["clearnet"] == "exit"


def test_a_hub_that_says_nothing_about_egress_is_not_reported_as_home_line():
    """The migration window: the console and the CLI are served from disk while the
    running hub keeps its old build. Inventing 'home line' there would be a privacy
    claim the hub never made."""
    assert cli.egress_line({}) is None
    assert cli.egress_line({"egress": "not a dict"}) is None
    assert cli.egress_line(None) is None


def test_the_cli_line_names_the_leak_then_names_the_hiding():
    exposed = cli.egress_line({"egress": egress.posture({})})
    assert exposed.startswith("egress") and "clearnet home line" in exposed
    assert "IP visible to the site" in exposed and "no SOCKS set" in exposed
    hidden = cli.egress_line({"egress": egress.posture(
        {egress.SOCKS_ENV: "127.0.0.1:9055", egress.HIDDEN_ENV: "1"})})
    assert "clearnet exit" in hidden and "(hidden)" in hidden
    assert "hidden_pull" in hidden and "direct-fallback" not in hidden


def test_hub_status_prints_egress_even_with_no_summary(tmp_hub, monkeypatch):
    """The live case: this hub has no /api/summary, so the hops tally is absent and
    egress is the only privacy sentence `hub status` can print."""
    monkeypatch.delenv(egress.SOCKS_ENV, raising=False)
    monkeypatch.delenv(egress.HIDDEN_ENV, raising=False)
    base = f"http://127.0.0.1:{tmp_hub.port}"
    out = []
    code = cli.run(["status"], base=base, token=tmp_hub.config["token"],
                   out=out.append)
    assert code == cli.EXIT_OK
    lines = [line for line in out if line.startswith("egress")]
    assert len(lines) == 1, out
    assert "clearnet home line" in lines[0], lines[0]
