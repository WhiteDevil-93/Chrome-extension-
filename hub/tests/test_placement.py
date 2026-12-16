"""Where the hub puts things: default root, and the Tor leaf that keeps exits apart."""

from __future__ import annotations

from hub.__main__ import _default_root
from hub.jobs import JobManager


def test_default_root_follows_the_library_target(tmp_path, monkeypatch):
    """The host's recorded target is the folder the operator chose and watches."""
    monkeypatch.setattr("hub.__main__.REPO_ROOT", tmp_path)
    (tmp_path / "native-host").mkdir()
    (tmp_path / "native-host" / "library-target.txt").write_text(
        "\\\\10.254.46.1\\A\\Downloads\\Ablierated\n", encoding="utf-8"
    )

    assert _default_root() == "\\\\10.254.46.1\\A\\Downloads\\Ablierated"


def test_default_root_without_a_target_stays_in_the_profile(tmp_path, monkeypatch):
    monkeypatch.setattr("hub.__main__.REPO_ROOT", tmp_path)
    assert _default_root().replace("/", "\\").endswith("Downloads\\Ablierated")


def test_a_proxy_item_takes_the_tor_leaf_under_the_requested_folder():
    assert JobManager._subdir_for("socks5h://127.0.0.1:9150", "Sex.com") == "Sex.com/Tor"
    assert JobManager._subdir_for("socks5h://127.0.0.1:9150", None) == "Tor"


def test_clearnet_items_keep_the_requested_folder_untouched():
    assert JobManager._subdir_for(None, "Sex.com") == "Sex.com"
    assert JobManager._subdir_for(None, None) is None


def test_item_subdir_reads_the_job_root_and_adds_the_leaf(tmp_hub, pair_token):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": "job-tor-leaf",
        "items": [{
            "itemId": "item-tor-leaf",
            "url": "https://example.test/video.mp4",
            "namingHint": "clip",
            "laneTag": "server-safe",
            "proxy": "socks5h://127.0.0.1:9150",
        }],
        "downloadRoot": "PlacementCheck",
        "source": "extension",
    })
    assert response.status_code == 200

    item = tmp_hub.db.get_item("item-tor-leaf")
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    assert jobs.item_subdir(item) == "PlacementCheck/Tor"


# RT-PROXYCOL: `_subdir_for` could only see a proxy the CLIENT named, and clients
# name one for .onion only. A hub with hidden_pull on therefore routed clearnet
# bytes through the exit while every file landed in the root folder (measured
# 2026-12-16: items.proxy NULL in 650/650, `Ablierated\Tor` empty since Dec 6,
# `hub status` reading `(hidden)`). `_effective_proxy` decides the hop at
# enqueue so placement can ask before the first write — route is only stamped
# after bytes move, so it cannot be the placement input.
#
# These arms pin three things the change does not: that placement and the
# request cannot drift apart, that the decision reads the ENVIRONMENT and not
# config.json, and therefore that a process launched without going through
# `hub/__main__` (which copies socks_proxy/hidden_pull into the env) silently
# places everything in the root exactly as before.

from hub.egress import HIDDEN_ENV, SOCKS_ENV
from hub.lanes.lane2_direct import _proxies_for


def _env(monkeypatch, socks=None, hidden=None):
    """One place to make a posture, and no leakage from the real environment."""
    for name in (SOCKS_ENV, HIDDEN_ENV):
        monkeypatch.delenv(name, raising=False)
    if socks is not None:
        monkeypatch.setenv(SOCKS_ENV, socks)
    if hidden is not None:
        monkeypatch.setenv(HIDDEN_ENV, hidden)


CLEARNET = "https://cdn.gff.network/p/a.mp4"
ONION = "https://abcdefghijklmnopqrstuvwxyz.onion/v/1"


def test_an_items_own_proxy_wins_without_consulting_the_posture(monkeypatch):
    # No exit in the environment at all, and the item still keeps the one it said.
    _env(monkeypatch)
    chosen = JobManager._effective_proxy(CLEARNET, "socks5h://127.0.0.1:9150")
    assert chosen == "socks5h://127.0.0.1:9150"
    assert JobManager._subdir_for(chosen, "PlacementCheck") == "PlacementCheck/Tor"


def test_a_process_that_never_set_the_env_places_exactly_as_before(monkeypatch):
    """The footgun, made visible: config.json is not read here.

    `_effective_proxy` calls `egress.posture()` with no argument, so it sees
    os.environ only. `hub/__main__` copies `socks_proxy` and `hidden_pull` out
    of config.json into ABL_HUB_SOCKS_PROXY / ABL_HUB_HIDDEN_PULL; a launcher
    that skips `__main__` gets an empty posture and the old placement, with no
    error and nothing in the boot log to say so.
    """
    _env(monkeypatch)
    assert JobManager._effective_proxy(CLEARNET, None) is None
    assert JobManager._effective_proxy(ONION, None) is None
    assert JobManager._subdir_for(None, "PlacementCheck") == "PlacementCheck"


def test_hidden_pull_sends_clearnet_through_the_exit_and_into_the_leaf(monkeypatch):
    """The decision that moves every future file out of the root folder."""
    _env(monkeypatch, socks="127.0.0.1:9055", hidden="1")
    chosen = JobManager._effective_proxy(CLEARNET, None)
    assert chosen == "127.0.0.1:9055"
    assert JobManager._subdir_for(chosen, "PlacementCheck") == "PlacementCheck/Tor"


def test_with_hidden_pull_off_clearnet_stays_home_and_onion_still_leaves(monkeypatch):
    _env(monkeypatch, socks="127.0.0.1:9055", hidden="0")
    assert JobManager._effective_proxy(CLEARNET, None) is None
    assert JobManager._subdir_for(None, "PlacementCheck") == "PlacementCheck"
    assert JobManager._effective_proxy(ONION, None) == "127.0.0.1:9055"


def test_the_folder_the_file_lands_in_matches_the_hop_the_request_rides(monkeypatch):
    """The invariant, not a snapshot: placement may never disagree with the lane.

    `_proxies_for` is the request's own decision and `_effective_proxy` is the
    folder's. They are written twice, on purpose, because enqueue happens long
    before the lane runs — which is exactly how they drifted the first time. The
    matrix checks the folder against the lane both on the value the client sent
    and on the value now stored on the item, so a stamp that is truthy but not
    usable cannot sneak in behind the folder logic.
    """
    cases = [
        (CLEARNET, None, "127.0.0.1:9055", "1"),
        (CLEARNET, None, "127.0.0.1:9055", "0"),
        (CLEARNET, None, "", None),
        (CLEARNET, "socks5h://127.0.0.1:9150", "", None),
        (ONION, None, "127.0.0.1:9055", "0"),
        (ONION, None, "", None),
    ]
    for url, client_proxy, socks, hidden in cases:
        _env(monkeypatch, socks=socks, hidden=hidden)
        chosen = JobManager._effective_proxy(url, client_proxy)
        into_leaf = str(JobManager._subdir_for(chosen, "PlacementCheck")).endswith("/Tor")
        rode_exit = _proxies_for({"url": url, "proxy": client_proxy}) is not None
        stamped = _proxies_for({"url": url, "proxy": chosen}) is not None
        assert into_leaf == rode_exit == stamped, (url, client_proxy, socks, hidden, chosen)
