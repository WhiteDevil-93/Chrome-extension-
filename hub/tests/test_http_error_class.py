"""RT-4XX: an HTTP status the origin answered is not "hub-offline".

Control-first, as everywhere else in this suite: the 410 behaviour RT-EXPIRED
established is re-pinned before any new mapping is believed, because the same
line in lane2 produced both and a regression there would quietly move 634 rows
out of `expired`.
"""

import sys

sys.path.insert(0, ".")

import pytest

from hub import lane_memory
from hub.lanes.lane2_direct import DEAD_LINK_STATUSES, _http_error
from hub.lanes.widepipe_segments import _http_failure
from hub.protocol import ErrorClass, HTTP_ERROR_CLASSES, http_error_class


def test_control_410_is_still_the_dead_link_it_always_was():
    """The one mapping the live db already depends on, quoted before the new ones."""
    assert http_error_class(410) == "expired-url"
    assert 410 in DEAD_LINK_STATUSES
    assert _http_error(410) == {"error": "expired-url", "code": "http-410"}


def test_the_measured_census_rows_are_no_longer_blamed_on_the_hub():
    """The live db carried these as errorClass='hub-offline' with an HTTP code:
    http-403 x5, http-410 x4, http-400 x3, http-404 x2."""
    assert http_error_class(403) == ErrorClass.AUTH_WALL.value
    assert http_error_class(400) == ErrorClass.BAD_REQUEST.value
    assert http_error_class(404) == ErrorClass.NOT_FOUND.value
    # Every one of them names a reply, so none of them names a missing network.
    for status in (400, 403, 404, 410):
        assert http_error_class(status) != ErrorClass.HUB_OFFLINE.value


def test_5xx_and_no_response_keep_the_word_that_is_true_for_them():
    """5xx really is 'the origin cannot serve this right now', and a status that
    never arrived is the only case hub-offline was ever honest about."""
    for status in (500, 502, 503, 504):
        assert http_error_class(status) == "hub-offline"
    for nothing in (None, "", "abc", []):
        assert http_error_class(nothing) == "hub-offline"


def test_an_unmapped_4xx_is_the_origin_refusing_us_not_the_network_absent():
    assert http_error_class(418) == "bad-request"
    assert http_error_class(499) == "bad-request"
    assert http_error_class(429) == "rate-limited"


def test_both_lanes_read_the_same_table():
    """The drift this fixes: widepipe filed a 410 manifest as engine-failed and
    a 404 manifest as engine-failed, on hosts whose engine is switched off."""
    assert _http_error(404)["error"] == "not-found"
    assert _http_failure(404) == "not-found"
    assert _http_failure(429) == "rate-limited"
    # Preserved on purpose: 410 is the signing-expiry shape, and a 500 is where
    # the segment retry path is built to meet an engine-shaped failure.
    assert _http_failure(410) == "signing-expired"
    assert _http_failure(500) == "engine-failed"


def test_the_ledger_word_for_each_code_is_unchanged_by_this_label_fix():
    """Falsifier: classify_lane_error reads the CODE, not the class, so the
    learned bypass cannot have moved. If this test ever fails, RT-4XX changed
    lane demotion as well as the row label and the operator was told only half
    the story."""
    assert lane_memory.classify_lane_error("http-403") == "blocked"
    assert lane_memory.classify_lane_error("http-410") == "unavailable"
    assert lane_memory.classify_lane_error("http-400") == "internal"
    assert lane_memory.classify_lane_error("http-404") == "internal"


@pytest.mark.parametrize("status", sorted(HTTP_ERROR_CLASSES))
def test_every_mapped_status_names_an_error_class_that_exists(status):
    name = http_error_class(status)
    assert name in {member.value for member in ErrorClass}, (status, name)
