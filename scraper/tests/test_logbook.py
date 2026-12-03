"""Logbook: no reason code, no line; no credentials, no exceptions."""

from __future__ import annotations

import json

import pytest

from scraper.core.logbook import Logbook, MissingReason, redact_value
from scraper.core.policy import Decision


def test_a_decision_without_a_reason_cannot_be_written(tmp_path):
    log = Logbook(tmp_path / "log.jsonl")
    # The discrimination test for this module: drop the reason gate and these
    # three lines land in the file, and "we did the thing" becomes a log entry.
    with pytest.raises(MissingReason):
        log.decide("fetch", Decision(True, "dom_dig", "unknown", ""))
    with pytest.raises(MissingReason):
        log.decide("fetch", Decision(True, "dom_dig", "unknown", "Not A Code"))
    with pytest.raises(MissingReason):
        log.decide("fetch", object())
    assert log.tail() == []


def test_namespaced_reason_codes_are_accepted(tmp_path):
    log = Logbook(tmp_path / "log.jsonl")
    line = log.decide("fetch", Decision(False, "dom_dig", "unknown", "robots-unreadable:http-403"))
    assert line["reason"] == "robots-unreadable:http-403"
    assert log.decide("fetch", Decision(True, "x", "y", "a.b:c-d_1"))["allowed"] is True


def test_a_decision_with_a_reason_carries_the_whole_lookup(tmp_path):
    log = Logbook(tmp_path / "log.jsonl")
    line = log.decide("enumerate", Decision(False, "enumeration", "unknown", "not-granted-for-unknown"))
    assert line["reason"] == "not-granted-for-unknown"
    assert line["allowed"] is False
    assert line["technique"] == "enumeration"
    assert line["site_class"] == "unknown"
    assert log.tail(1) == [line]


def test_credential_fields_are_replaced_by_their_length(tmp_path):
    log = Logbook(tmp_path / "log.jsonl")
    line = log.event("request", cookie="session=super-secret-value", url="http://127.0.0.1:9/a")
    assert line["cookie"] == f"[redacted:{len('session=super-secret-value')} chars]"
    assert "super-secret" not in json.dumps(line)


def test_nested_headers_and_lists_are_redacted():
    redacted = redact_value(
        {
            "headers": {"Cookie": "a=1", "Authorization": "Bearer x", "Accept": "*/*"},
            "tokens": ["deadbeef"],
            "count": 3,
        }
    )
    assert redacted["headers"]["Cookie"].startswith("[redacted:")
    assert redacted["headers"]["Authorization"].startswith("[redacted:")
    assert redacted["headers"]["Accept"] == "*/*"
    assert redacted["count"] == 3
    assert "a=1" not in json.dumps(redacted)


def test_signed_url_query_strings_are_dropped():
    redacted = redact_value("https://cdn.test/a/b.mp4?Policy=SECRET&Signature=SECRET2&n=1")
    assert redacted == "https://cdn.test/a/b.mp4"


def test_url_inside_a_nested_field_is_dropped_too():
    redacted = redact_value({"media": {"items": ["https://cdn.test/x.mp4?sig=1"]}})
    assert redacted["media"]["items"] == ["https://cdn.test/x.mp4"]


def test_file_is_jsonl_and_tail_is_oldest_first(tmp_path):
    path = tmp_path / "log.jsonl"
    log = Logbook(path)
    for index in range(5):
        log.event("probe", index=index)
    lines = path.read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 5
    assert [json.loads(line)["index"] for line in lines] == [0, 1, 2, 3, 4]
    assert [entry["index"] for entry in log.tail(2)] == [3, 4]


def test_memory_only_logbook_still_tails(tmp_path):
    log = Logbook()
    log.event("heartbeat", ok=True)
    assert log.tail(1)[0]["kind"] == "heartbeat"
    assert log.lines()[0]["ok"] is True


def test_unserialisable_values_become_type_markers():
    class Opaque:
        pass

    assert redact_value({"obj": Opaque()}) == {"obj": "[Opaque]"}
