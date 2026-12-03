"""The witness lane: a page's own requests, turned into findings.

The lane's value and its cost are the same thing — it runs the page — so the
tests are mostly about when it is *not* allowed to:

* it refuses for the operator's own subscribed hosts even though they granted
  enumeration and the API replay, because running a page spends a session on a
  guess;
* a refusal costs **zero page loads**, proven by a witness that counts calls;
* with no browser at all it stops with a name (`no-browser`) rather than
  reporting an empty list, because "no media here" and "nobody looked" have to
  stay different sentences;
* a fetch the page made to a host the operator never listed is dropped and
  logged, not raised — the site's mess must not cost the run its in-scope media.

No browser is launched anywhere in this file: the witness is a recorded
transcript, which is the whole point of the seam.
"""

from __future__ import annotations

import pytest

from scraper.core.logbook import Logbook
from scraper.detectors.base import KIND_IMAGE, KIND_MANIFEST, KIND_VIDEO, TechniqueRefused
from scraper.posture.viewer_emulation import (
    NO_BROWSER,
    TECHNIQUE,
    NoBrowser,
    Observed,
    ViewerEmulation,
    browser_witness,
)
from scraper.testing import DEV_OPTIN  # noqa: F401 - re-exported for the fixture

LOOPBACK_PAGE = "http://127.0.0.1:8099/watch/1"
SUBSCRIBED_PAGE = "https://media.test/watch/1"


class Witness:
    """A recorded transcript that counts how many times it was asked to load."""

    def __init__(self, *observed: Observed | dict) -> None:
        self.observed = list(observed)
        self.loaded: list[str] = []

    def __call__(self, page_url: str):
        self.loaded.append(page_url)
        return self.observed


def log_reasons(logbook: Logbook) -> list[str]:
    return [str(line.get("reason", "")) for line in logbook.lines()]


# -- what it finds ----------------------------------------------------------


def test_the_page_s_own_requests_become_findings(targets_cfg):
    """The asset a JavaScript player asked for, which no parser could have seen."""
    witness = Witness(
        Observed(url="http://127.0.0.1:8099/clip.mp4", content_type="video/mp4"),
        Observed(url="/playlist/master.m3u8"),
        Observed(url="http://127.0.0.1:8099/poster.jpg", content_type="image/jpeg"),
    )
    findings = ViewerEmulation(targets_cfg, witness).observe(LOOPBACK_PAGE)

    assert [(f.url, f.kind, f.technique) for f in findings] == [
        ("http://127.0.0.1:8099/clip.mp4", KIND_VIDEO, TECHNIQUE),
        ("http://127.0.0.1:8099/playlist/master.m3u8", KIND_MANIFEST, TECHNIQUE),
        ("http://127.0.0.1:8099/poster.jpg", KIND_IMAGE, TECHNIQUE),
    ]


def test_a_type_with_no_media_shaped_path_still_counts(targets_cfg):
    """An extensionless CDN endpoint is media when the response says so."""
    witness = Witness(Observed(url="http://127.0.0.1:8099/stream?id=77", content_type="video/mp4"))
    findings = ViewerEmulation(targets_cfg, witness).observe(LOOPBACK_PAGE)
    assert [f.kind for f in findings] == [KIND_VIDEO]


def test_a_manifest_named_only_by_its_type_is_still_a_manifest(targets_cfg):
    """A DASH endpoint with a query and no extension is a manifest, not a blob."""
    witness = Witness(
        Observed(url="http://127.0.0.1:8099/segmented?id=3", content_type="application/dash+xml")
    )
    assert [f.kind for f in ViewerEmulation(targets_cfg, witness).observe(LOOPBACK_PAGE)] == [
        KIND_MANIFEST
    ]


def test_octet_stream_is_not_evidence_of_a_kind(targets_cfg):
    """The lazy server's default header names no media type, so it admits none.

    Reading it as video is how a JSON error body with the wrong header becomes a
    download plan.
    """
    witness = Witness(
        Observed(url="http://127.0.0.1:8099/blob", content_type="application/octet-stream")
    )
    assert ViewerEmulation(targets_cfg, witness).observe(LOOPBACK_PAGE) == []


def test_the_page_s_own_tracking_calls_are_not_media(targets_cfg):
    """Everything the page fetched is evidence; most of it is not media.

    A tracking pixel that *is* a ``.gif`` is media by the same rule the extension
    uses — the point here is the call with no media shape at all.
    """
    witness = Witness(
        Observed(url="http://127.0.0.1:8099/beacon", content_type="message/http"),
        Observed(url="http://127.0.0.1:8099/ping", content_type="text/html"),
        Observed(url="http://127.0.0.1:8099/real.mp4"),
    )
    findings = ViewerEmulation(targets_cfg, witness).observe(LOOPBACK_PAGE)
    assert [f.url for f in findings] == ["http://127.0.0.1:8099/real.mp4"]


def test_an_error_the_browser_saw_is_not_a_finding(targets_cfg):
    """A 403 the player retried is not proof the asset is there."""
    witness = Witness(
        Observed(url="http://127.0.0.1:8099/gone.mp4", status=403),
        Observed(url="http://127.0.0.1:8099/ok.mp4", status=200),
    )
    assert [f.url for f in ViewerEmulation(targets_cfg, witness).observe(LOOPBACK_PAGE)] == [
        "http://127.0.0.1:8099/ok.mp4"
    ]


# -- what it refuses --------------------------------------------------------


def test_a_subscribed_origin_is_refused_because_running_the_page_spends_a_session(
    subscribed_cfg,
):
    """The strictest row in the grant table, pinned here from the lane's side.

    The operator's subscription grants enumeration and the API replay; it does
    not grant running their logged-in page for a guess.
    """
    logbook = Logbook()
    lane = ViewerEmulation(subscribed_cfg, Witness(), logbook)
    with pytest.raises(TechniqueRefused) as raised:
        lane.observe(SUBSCRIBED_PAGE)

    assert raised.value.technique == TECHNIQUE
    assert raised.value.decision.allowed is False
    # The table's own sentence, not a paraphrase of it.
    assert "not-granted-for-subscribed" in log_reasons(logbook)


def test_a_policy_refusal_costs_zero_page_loads(subscribed_cfg):
    """The gate runs before the browser, which is what the counter proves."""
    witness = Witness(Observed(url="http://127.0.0.1:8099/clip.mp4"))
    with pytest.raises(TechniqueRefused):
        ViewerEmulation(subscribed_cfg, witness).observe(SUBSCRIBED_PAGE)
    assert witness.loaded == []


def test_no_browser_is_a_named_stop_not_an_empty_result(targets_cfg):
    """An empty list here would read as "this page has no media"."""
    logbook = Logbook()
    with pytest.raises(NoBrowser):
        ViewerEmulation(targets_cfg, None, logbook).observe(LOOPBACK_PAGE)
    assert NO_BROWSER in log_reasons(logbook)


def test_an_off_allowlist_fetch_is_dropped_and_logged_and_the_rest_survive(targets_cfg):
    """One CDN the operator never listed must not cost the run its in-scope media."""
    logbook = Logbook()
    witness = Witness(
        Observed(url="https://cdn-the-operator-never-listed.example/a.mp4"),
        Observed(url="http://127.0.0.1:8099/b.mp4"),
    )
    findings = ViewerEmulation(targets_cfg, witness, logbook).observe(LOOPBACK_PAGE)

    assert [f.url for f in findings] == ["http://127.0.0.1:8099/b.mp4"]
    assert log_reasons(logbook).count("not-in-allowlist") == 1


# -- the seam ---------------------------------------------------------------


def test_the_lane_imports_no_browser_driver():
    """The seam is the design: no playwright, no Selenium, no CDP client.

    A driver import in this module would make the lane untestable without a
    browser and unrunnable without an operator choosing one.
    """
    import scraper.posture.viewer_emulation as module

    imports = [
        line.strip()
        for line in open(module.__file__, encoding="utf-8")
        if line.strip().startswith(("import ", "from "))
    ]
    joined = " ".join(imports).lower()
    for banned in ("playwright", "selenium", "cdp", "DrissionPage"):
        assert banned not in joined, f"{banned} must not be imported here"


def test_an_operator_loader_is_adapted_to_observed(targets_cfg):
    """The adapter accepts what a real listener yields: dicts, objects, or bare URLs."""
    loader = lambda url: [  # noqa: E731 - a stand-in for page.on("response")
        {"url": "http://127.0.0.1:8099/a.mp4", "contentType": "video/mp4", "status": 200},
        type("Resp", (), {"url": "http://127.0.0.1:8099/b.mp4"})(),
    ]
    findings = ViewerEmulation(targets_cfg, browser_witness(loader)).observe(LOOPBACK_PAGE)
    assert [f.url for f in findings] == [
        "http://127.0.0.1:8099/a.mp4",
        "http://127.0.0.1:8099/b.mp4",
    ]
