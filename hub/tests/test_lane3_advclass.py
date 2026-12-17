"""RT-ADVCLASS — what lane 3 advanced is allowed to call a yt-dlp death.

The premise is a measurement, not a theory. `lane3_advanced.py` answered
`hub-offline` ("the hub could not reach the origin") for every subprocess death
while `lane3_widepipe.py` answered `engine-failed` for the same shape of event at
twelve sites, and `widepipe_segments.py:122` goes out of its way never to call an
answered thing `hub-offline`. On the live table 2026-12-16 a retried row died in
**10728 ms** as `failed / hub-offline / yt-dlp-exit-1`, and the retry that killed
it was answered by the same hub in the same second — so the class was the lane's
default, not a reading of liveness.

The consequence is not cosmetic. `app.py:1566-1567` (RT-LANEBLAME) charges the
lane only when `classify_lane_error` does not say "unavailable", and it said
"unavailable" for `hub-offline`. An engine that exits 1 on a URL is a fact about
this lane on this host, so from here it is charged; a death the engine's own
words blame on the hop is not.
"""

import pytest

from hub.jobs import JobManager
from hub.lanes import Lane3Advanced
from hub.lanes import lane3_advanced as l3
from hub.lanes.lane3_advanced import _engine_death
from hub.protocol import ErrorClass
from hub import lane_memory

SOCKS_WORDS = ("ERROR: unable to download: SOCKSHTTPSConnectionPool"
               "(host='Exit', port=9050): General SOCKS server failure")
RESET_WORDS = ("ERROR: Unable to download video data: ('Connection aborted.', "
               "ConnectionResetError(10054, 'An existing connection was forcibly "
               "closed by the remote host'))")
PLAIN_404 = "ERROR: unable to download video data: HTTP Error 404: Not Found"
# RT-HTTPWORD: status-free engine words — this is what `engine-failed` is for.
PLAIN_SOCKET = ("ERROR: Unable to download video data: <urlopen error "
                "[WinError 10061] No connection could be made because the target "
                "machine actively refused it>")
# The two below are quoted from a real run of this machine's yt-dlp against a
# local origin (redteam/scratch/rt_httpword_probe.py, 2026-12-16), not invented.
YTDLP_404 = ("[generic] Extracting URL: http://127.0.0.1:64179/video.mp4 "
             "[generic] video: Downloading webpage ERROR: [generic] video: "
             "Unable to download webpage: HTTP Error 404: Not Found "
             "(caused by <HTTPError 404: Not Found>)")
YTDLP_403 = ("[generic] video: Downloading webpage ERROR: [generic] video: "
             "Unable to download webpage: HTTP Error 403: Forbidden "
             "(caused by <HTTPError 403: Forbidden>)")
YTDLP_410 = "ERROR: [generic] video: Unable to download webpage: HTTP Error 410: Gone"
YTDLP_429 = "ERROR: [generic] video: Unable to download video data: HTTP Error 429: Too Many Requests"
YTDLP_503 = "ERROR: [generic] video: Unable to download webpage: HTTP Error 503: Service Unavailable"
EXIT1 = {"error": "engine-failed", "code": "yt-dlp-exit-1"}


@pytest.fixture
def lane(tmp_hub, pair_token, monkeypatch):
    """A lane whose subprocess is whatever the test says it is.

    `_run` is the real subprocess plumbing (Popen, part-file sampling, log
    capture) and is covered end-to-end by tests/test_lane3.py; the arms below
    are about the class this lane reports for a death, so they replace `_run`
    and keep `fetch_item`'s own bookkeeping — stamps, attempts, proxies.
    """
    monkeypatch.setattr(l3, "probe_binaries", lambda: {"yt-dlp": "yt-dlp"})
    jobs = JobManager(tmp_hub.db, tmp_hub.disk, tmp_hub.telemetry)
    return Lane3Advanced(tmp_hub.disk, jobs, tmp_hub.telemetry)


def _item(tmp_hub, url="https://adv.test/video.mp4", item_id="item-adv", proxy=None):
    payload = {"itemId": item_id, "url": url, "namingHint": "adv",
               "laneTag": "advanced", "priority": 50}
    if proxy:
        payload["proxy"] = proxy
    r = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}", "items": [payload],
        "downloadRoot": "Downloads", "source": "extension"})
    assert r.status_code == 200, r.text
    item = tmp_hub.db.get_item(item_id)
    # `_proxies_for` reads item["proxy"] first, so a dict copy is enough to put
    # the attempt on a hop without depending on what /enqueue persists.
    return dict(item, proxy=proxy) if proxy and not item.get("proxy") else item


def _answers(monkeypatch, code, output, timed_out=False, landed=0):
    def fake(self, cmd, part, iid, on_progress):
        if landed:
            part.parent.mkdir(parents=True, exist_ok=True)
            part.write_bytes(b"z" * landed)
        return (code, output, timed_out)
    monkeypatch.setattr(Lane3Advanced, "_run", fake)


def test_control_an_engine_that_finishes_reports_no_error(tmp_hub, lane, monkeypatch):
    """Control first: a clean exit with bytes on disk yields success, so every
    arm below is measuring a failure this lane actually saw.

    The row is parked out of `queued` first, because the hub's own worker pool
    is live inside the fixture and would otherwise be racing this direct
    `fetch_item` for the same `.part` — exactly the collision the completion
    step renames away."""
    item = _item(tmp_hub)
    tmp_hub.db.update_item(item["itemId"], status="paused")
    _answers(monkeypatch, 0, "", landed=4096)
    result = lane.fetch_item(item)
    assert "error" not in result, result
    assert result["degraded"] is False
    assert result["bytesDone"] == 4096, result


def test_a_nonzero_exit_is_the_engines_failure_not_the_hubs(tmp_hub, lane, monkeypatch):
    """The hub spawned the child and the child answered 1. Nothing in that
    sequence says the origin was unreachable. RT-HTTPWORD: the words here are
    deliberately status-free — when yt-dlp names a status, the status leads.
    See the RT-HTTPWORD arms at the foot of this file."""
    _answers(monkeypatch, 1, PLAIN_SOCKET)
    assert lane.fetch_item(_item(tmp_hub)) == EXIT1


def test_the_engines_own_words_can_blame_the_hop(tmp_hub, lane, monkeypatch):
    """PROXY_FAILURE_HINTS are ungated, so a SOCKS failure inside yt-dlp's
    output names the road even when this hub asked for no hop."""
    _answers(monkeypatch, 1, SOCKS_WORDS)
    assert lane.fetch_item(_item(tmp_hub)) == {"error": "proxy-down",
                                               "code": "yt-dlp-exit-1"}


def test_a_proxied_mid_stream_reset_blames_the_hop(tmp_hub, lane, monkeypatch):
    """RT-NAMETIMEOUT's rule, applied to the third lane: a reset or stall on a
    pull that rode a named exit is the exit's."""
    _answers(monkeypatch, 1, RESET_WORDS)
    assert lane.fetch_item(_item(tmp_hub, proxy="127.0.0.1:9055"))["error"] == "proxy-down"


def test_the_same_reset_on_the_home_line_stays_the_engines(tmp_hub, lane, monkeypatch):
    """The falsifier for the gate above: same words, no hop, so the lane keeps
    the charge. A clearnet origin resetting a socket IS the origin."""
    _answers(monkeypatch, 1, RESET_WORDS)
    assert lane.fetch_item(_item(tmp_hub)) == EXIT1


def test_a_spawn_that_never_started_is_engine_failed(tmp_hub, lane, monkeypatch):
    """probe_binaries said yes and the launch still failed — a sharing
    violation or a fork limit. No network event exists in that arm at all."""
    def exploding_popen(*args, **kwargs):
        raise OSError(2, "The system cannot find the file specified")

    monkeypatch.setattr(l3.subprocess, "Popen", exploding_popen)
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/spawn.mp4",
                                   item_id="item-adv-spawn"))
    assert result["error"] == "engine-failed", result
    assert result["code"].startswith("FileNotFoundError: ")
    assert "system cannot find the file specified" in result["code"]


def test_a_timeout_still_names_the_road(tmp_hub, lane, monkeypatch):
    """The one arm that keeps hub-offline, deliberately: a timeout is the
    absence of an answer with the hub demonstrably alive."""
    _answers(monkeypatch, None, "", True)
    assert lane.fetch_item(_item(tmp_hub, url="https://adv.test/slow.mp4",
                                 item_id="item-adv-to")) == {
        "error": "hub-offline", "code": "yt-dlp-timeout"}


def test_a_proxied_timeout_names_the_hop(tmp_hub, lane, monkeypatch):
    """Same stall, one hop under it, and the operator needs a different door:
    rotate the exit rather than blame the URL."""
    _answers(monkeypatch, None, "", True)
    assert lane.fetch_item(_item(tmp_hub, url="https://adv.test/slow.mp4",
                                 item_id="item-adv-to2",
                                 proxy="127.0.0.1:9055")) == {
        "error": "proxy-down", "code": "yt-dlp-timeout"}


def test_the_reclass_moves_the_ledger_blame_only_for_a_real_engine_defect():
    """The consequence, stated as an assertion: RT-LANEBLAME exempts
    "unavailable" from the three-fails demotion, so the class decides who is
    charged. An engine death now charges the lane; a hop death does not; the
    old hub-offline timeout keeps its exemption."""
    assert lane_memory.classify_lane_error("yt-dlp-exit-1",
                                          error_class="engine-failed") == "internal"
    assert lane_memory.classify_lane_error("yt-dlp-exit-1",
                                          error_class="proxy-down") == "unavailable"
    assert lane_memory.classify_lane_error("yt-dlp-timeout",
                                          error_class="hub-offline") == "unavailable"


@pytest.mark.parametrize("output,proxied,expected", [
    (PLAIN_SOCKET, False, "engine-failed"),
    (PLAIN_SOCKET, True, "engine-failed"),
    ("", False, "engine-failed"),
    ("", True, "engine-failed"),
    (RESET_WORDS, False, "engine-failed"),
    ("Killed", True, "engine-failed"),
    (YTDLP_404, False, "not-found"),
    (YTDLP_403, False, "auth-wall"),
    (YTDLP_429, True, "rate-limited"),
    (YTDLP_410, False, "expired-url"),
    (YTDLP_503, False, "hub-offline"),
    (SOCKS_WORDS, False, "proxy-down"),
    (RESET_WORDS, True, "proxy-down"),
])
def test_what_each_set_of_engine_words_is_called(output, proxied, expected):
    """RT-ADVCLASS + RT-HTTPWORD in one table: an exit code is an answer, so
    nothing here is filed as "the hub could not reach the origin" on the lane's
    own say-so. A status in the engine's words names the failure — 404 is
    `not-found`, 403 is `auth-wall`, 429 is `rate-limited`, 410 is
    `expired-url` — and the single `hub-offline` row is the 5xx, which is the
    road by `protocol.http_error_class`'s own rule, not the lane's default.
    Status-free words and a dead hop are the only routes to `engine-failed`."""
    assert _engine_death(output, 1, proxied) == expected


# ---------------------------------------------------------------------------
# RT-TIMEOUTWORDS: the killed run used to report nothing at all.
# ---------------------------------------------------------------------------

def _stalling(monkeypatch, words):
    """A yt-dlp stand-in that writes to its own stdout file and never exits.

    `_run` passes the temporary log as `stdout=`, which is the only reason a
    killed child can have words at all — and until RT-TIMEOUTWORDS those words
    were read by nobody: the kill path returned the literal empty string.
    """
    class Stalling:
        def __init__(self, cmd, stdout=None, **_kwargs):
            self.returncode = None
            if stdout is not None and words:
                stdout.write(words)
                stdout.flush()

        def poll(self):
            return None

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            self.returncode = -9

    monkeypatch.setattr(l3.subprocess, "Popen", Stalling)
    monkeypatch.setattr(l3, "LANE3_TIMEOUT_SEC", 0.05)
    monkeypatch.setattr(l3, "LANE3_POLL_SEC", 0.01)


def test_run_reports_the_engines_last_words_when_it_kills_it(tmp_hub, lane, monkeypatch):
    """Control first, at the plumbing level: the killed child's log is read."""
    _stalling(monkeypatch, "Downloading:  12%  ERROR: unable to connect\n")
    part = tmp_hub.disk.part_path("words.mp4", "Downloads")
    code, output, timed_out = lane._run(["yt-dlp", "-o", str(part), "u"], part,
                                        "item-words", None)
    assert (code, timed_out) == (None, True)
    assert "unable to connect" in output, output
    assert "\n" not in output, "the tail is not collapsed for the code column"


def test_a_killed_run_carries_its_words_into_the_error_code(tmp_hub, lane, monkeypatch):
    """The operator's view: `yt-dlp-timeout` alone said nothing about a stall."""
    _stalling(monkeypatch, "ERROR: socket timed out while reading")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/words.mp4",
                                   item_id="item-words-code"))
    assert result["error"] == "hub-offline", result
    assert result["code"].startswith("yt-dlp-timeout:"), result
    assert "socket timed out while reading" in result["code"], result


def test_a_killed_run_with_no_words_still_reports_the_bare_code(tmp_hub, lane, monkeypatch):
    """Back-compat: a silent child must not produce `yt-dlp-timeout: ` with a
    dangling colon, which is the shape the pre-existing timeout test asserts."""
    _stalling(monkeypatch, "")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/silent.mp4",
                                   item_id="item-words-silent"))
    assert result == {"error": "hub-offline", "code": "yt-dlp-timeout"}, result


def test_words_that_name_the_hop_blame_it_even_on_the_home_line(tmp_hub, lane, monkeypatch):
    """The third witness RT-NAMETIMEOUT could not use: a home-line stall whose
    own words say SOCKS is the road, not the URL."""
    _stalling(monkeypatch, "ERROR: General SOCKS server failure")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/hop.mp4",
                                   item_id="item-words-hop"))
    assert result["error"] == "proxy-down", result
    assert "SOCKS server failure" in result["code"], result


def test_the_words_are_bounded_to_the_error_code_budget(tmp_hub, lane, monkeypatch):
    """An hour of chatter must not turn the errorCode column into a log."""
    _stalling(monkeypatch, ("ytdlp babble " * 600) + "TAILWORD")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/noisy.mp4",
                                   item_id="item-words-noisy"))
    assert len(result["code"]) <= 400, len(result["code"])
    assert result["code"].endswith("TAILWORD"), result["code"][-40:]


# ---------------------------------------------------------------------------
# RT-HTTPWORD: yt-dlp's own status names the failure — in the class AND in the
# errorCode, which is where the dead-link tally and the console's mix read it.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("words,error_class,code", [
    (YTDLP_404, "not-found", "http-404 (yt-dlp-exit-1)"),
    (YTDLP_403, "auth-wall", "http-403 (yt-dlp-exit-1)"),
    (YTDLP_410, "expired-url", "http-410 (yt-dlp-exit-1)"),
    (YTDLP_429, "rate-limited", "http-429 (yt-dlp-exit-1)"),
    (YTDLP_503, "hub-offline", "http-503 (yt-dlp-exit-1)"),
])
def test_a_status_in_the_engines_words_leads_the_class_and_the_code(
        tmp_hub, lane, monkeypatch, words, error_class, code):
    """104 live rows already read `http-...` and every one is server-safe; this
    is the advanced lane starting to speak the same shape."""
    _answers(monkeypatch, 1, words)
    status = code.split("-")[1].split(" ")[0]
    result = lane.fetch_item(_item(tmp_hub, url=f"https://adv.test/{status}.mp4",
                                   item_id=f"item-http-{status}"))
    assert result == {"error": error_class, "code": code}, result


def test_an_advanced_410_is_a_dead_link_not_a_lane_defect(tmp_hub, lane, monkeypatch):
    """The consequence worth the change: `expired-url` is in DEAD_LINK_ERRORS
    (`app.py:57`), so the worker files the row `expired` and does not charge the
    lane (`classify_lane_error` sees `http-410` in the code), and the dead-link
    tally's `%http-410%` pattern can finally see an advanced row."""
    from hub import app as app_module
    from hub import db as db_module
    assert ErrorClass.EXPIRED_URL.value in app_module.DEAD_LINK_ERRORS
    _answers(monkeypatch, 1, YTDLP_410)
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/gone.mp4",
                                   item_id="item-http-410-consequence"))
    assert result["error"] == "expired-url", result
    assert lane_memory.classify_lane_error(result["code"],
                                          error_class=result["error"]) == "unavailable"
    assert "http-410" in db_module.DEAD_LINK_CAUSE_WHERE
    assert "http-410" in result["code"]


def test_a_status_free_death_keeps_the_bare_exit_code(tmp_hub, lane, monkeypatch):
    """Nothing is lost when yt-dlp says nothing useful: the code stays exactly
    `yt-dlp-exit-1`, which is what the 20 rows already in the table read."""
    _answers(monkeypatch, 7, "Killed")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/killed.mp4",
                                   item_id="item-http-bare"))
    assert result == {"error": "engine-failed", "code": "yt-dlp-exit-7"}, result


def test_an_argument_failure_keeps_its_words_without_the_signed_query(tmp_hub, lane, monkeypatch):
    _answers(monkeypatch, 2, "ERROR: invalid option --x https://cdn.test/a?secret=1")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/bad-args.mp4",
                                   item_id="item-bad-args"))
    assert result["code"].startswith("yt-dlp-exit-2: ERROR: invalid option --x"), result
    assert "secret=1" not in result["code"]
    assert "REDACTED-QUERY" in result["code"]


def test_a_hop_death_still_outranks_a_status(tmp_hub, lane, monkeypatch):
    """Order matters: a 503 whose words also name the hop is the road, not the
    origin's status, because the lane cannot tell a hop's 503 from the CDN's."""
    _answers(monkeypatch, 1, YTDLP_503 + " (SOCKSHTTPSConnectionPool: General "
                                          "SOCKS server failure)")
    result = lane.fetch_item(_item(tmp_hub, url="https://adv.test/hop503.mp4",
                                   item_id="item-http-hop503"))
    assert result["error"] == "proxy-down", result
    assert result["code"] == "http-503 (yt-dlp-exit-1)", result
