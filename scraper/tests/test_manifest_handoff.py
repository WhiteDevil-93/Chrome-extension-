"""The handoff is only real if widepipe's parser reads what the writer emits.

A "manifest" nobody downstream can parse is a log file with ambitions, so every
test here round-trips through the toolkit seam — the same
:func:`widepipe.manifest.parse_manifest` the acquisition pipeline calls — rather
than asserting on the writer's own string shape. Two failures this pins:

* a JSON envelope (the obvious thing to emit) parses as ``kind="unknown"`` with
  no media at all, silently, which is why the manifest is HLS/MPD text and the
  metadata is a sidecar;
* a manifest naming an off-allowlist host would hand widepipe a URL to fetch
  that the operator never listed — the guard therefore runs at emit time, and
  the refusal is proven by an empty output directory, not by a message.
"""

from __future__ import annotations

import json

import pytest

from scraper.core.targets import TargetDenied, assert_allowed
from scraper.output import AcquisitionItem, ManifestWriter, render_hls, render_mpd, sidecar
from scraper.testing import DEV_OPTIN, make_targets
from scraper.toolkit import parse_manifest

TARGETS = make_targets()
BASE = "http://127.0.0.1:8099/"
MEDIA = f"{BASE}media/100.mp4"
SECOND = f"{BASE}media/101.mp4"
OFF_SCOPE = "http://host-the-operator-never-listed.example/x.mp4"
COOKIE_VALUE = "sid=operator-owned-synthetic-session"
WIDEVINE = "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"


def _item(url: str = MEDIA, **overrides: object) -> AcquisitionItem:
    fields: dict[str, object] = {
        "url": url,
        "headers": (
            ("Referer", f"{BASE}watch/100"),
            ("Accept-Encoding", "identity"),
            ("Cookie", COOKIE_VALUE),
        ),
        "referer": f"{BASE}watch/100",
        "session": "sex.com:operator-profile",
        "title": "found-on-page-100",
        "duration": 42.0,
    }
    fields.update(overrides)
    return AcquisitionItem(**fields)  # type: ignore[arg-type]


def test_widepipe_reads_the_manifest_the_writer_emits():
    text = render_hls([_item(), _item(SECOND, title="found-on-page-101")], TARGETS)
    parsed = parse_manifest(text, base_url=BASE)
    assert parsed.kind == "hls"
    assert parsed.live is False
    assert parsed.resolved_media() == [MEDIA, SECOND]


def test_a_json_envelope_would_have_parsed_as_nothing_at_all():
    """Why the manifest is a playlist and the metadata is a sidecar."""
    parsed = parse_manifest(json.dumps(sidecar([_item()], TARGETS)), base_url=BASE)
    assert parsed.kind == "unknown"
    assert parsed.resolved_media() == []


def test_every_media_url_in_the_manifest_passes_the_allowlist():
    text = render_hls([_item(), _item(SECOND)], TARGETS)
    parsed = parse_manifest(text, base_url=BASE)
    urls = parsed.resolved_media()
    assert urls
    for url in urls:
        assert assert_allowed(url, TARGETS)


def test_a_manifest_cannot_name_a_host_the_operator_did_not_list(tmp_path):
    writer = ManifestWriter(TARGETS)
    items = [_item(), _item(OFF_SCOPE)]
    with pytest.raises(TargetDenied):
        writer.build(items)
    with pytest.raises(TargetDenied):
        writer.write(tmp_path, "run", items)
    # Refused before anything was written, so no half-handoff is left on disk.
    assert list(tmp_path.iterdir()) == []


def test_a_licence_endpoint_is_guarded_like_the_media_it_serves():
    item = _item(
        licence_urls=("http://host-the-operator-never-listed.example/licence",),
        protection_scheme=WIDEVINE,
    )
    with pytest.raises(TargetDenied):
        render_mpd([item], TARGETS)


def test_the_dash_handoff_carries_the_licence_blob_and_scheme_to_acquisition():
    item = _item(
        licence_urls=(f"{BASE}licence/widevine",),
        pssh="AAAAB3Bwc2hqaXNzeW50aGV0aWM=",
        protection_scheme=WIDEVINE,
    )
    text = render_mpd([item], TARGETS, live=True)
    parsed = parse_manifest(text, base_url=BASE)
    assert parsed.kind == "dash"
    assert parsed.live is True
    assert parsed.resolved_media() == [MEDIA]
    assert parsed.resolved_licences() == [f"{BASE}licence/widevine"]
    assert parsed.protection_schemes == [WIDEVINE]
    assert parsed.pssh == ["AAAAB3Bwc2hqaXNzeW50aGV0aWM="]


def test_the_sidecar_names_the_session_instead_of_copying_the_credential():
    record = sidecar([_item()], TARGETS)
    text = json.dumps(record)
    assert COOKIE_VALUE not in text
    assert "Cookie" not in text
    entry = record[MEDIA]
    assert entry["session"] == "sex.com:operator-profile"
    assert entry["referer"] == f"{BASE}watch/100"
    # The request shape that is not a credential still rides along.
    assert ("Accept-Encoding", "identity") in entry["headers"]


def test_both_files_land_and_the_one_on_disk_is_what_widepipe_reads(tmp_path):
    writer = ManifestWriter(TARGETS)
    manifest_path, sidecar_path = writer.write(tmp_path, "run", [_item(), _item(SECOND)])
    assert manifest_path.name == "run.m3u8"
    assert sidecar_path.name == "run.sidecar.json"
    parsed = parse_manifest(manifest_path.read_text(encoding="utf-8"), base_url=BASE)
    assert parsed.kind == "hls"
    assert parsed.resolved_media() == [MEDIA, SECOND]
    assert json.loads(sidecar_path.read_text(encoding="utf-8"))[MEDIA]["session"]


def test_a_subscribed_origin_can_be_handed_off_once_the_opt_in_is_set(monkeypatch):
    """The guard is the repo's allowlist, so a listed dev origin passes through."""
    monkeypatch.setenv(DEV_OPTIN, "1")
    url = "https://media.test/streams/7.mp4"
    text = render_hls([_item(url)], TARGETS)
    parsed = parse_manifest(text, base_url="https://media.test/streams/")
    assert parsed.resolved_media() == [url]



def test_handoff_items_are_the_same_filtered_collection_as_the_files():
    ad = _item(f"{BASE}ads/p6n6mu4n228s/banner", title="advertisement")
    built = ManifestWriter(TARGETS).build([_item(), ad])
    assert [item.url for item in built.items] == [MEDIA]
    assert MEDIA in built.sidecar
    assert ad.url not in built.sidecar
    assert ad.url not in built.manifest


def test_sidecar_referer_uses_the_shared_query_redactor():
    item = _item(referer=f"{BASE}watch/100?token=SYNTHETIC&sig=secret")
    built = ManifestWriter(TARGETS).build([item])
    referer = built.sidecar[MEDIA]["referer"]
    assert "SYNTHETIC" not in referer
    assert "secret" not in referer
    assert "[REDACTED-QUERY]" in referer


@pytest.mark.parametrize("duration", [float("nan"), float("inf"), float("-inf"), "bad", -2])
def test_hls_duration_and_title_metadata_stay_parseable(duration):
    text = render_hls(
        [_item(title="first line\nsecond,line", duration=duration)], TARGETS
    )
    assert "#EXTINF:0.000,first line second,line\n" in text
    assert parse_manifest(text, base_url=BASE).resolved_media() == [MEDIA]


def test_mpd_title_is_single_line_xml_text():
    import xml.etree.ElementTree as ET

    text = render_mpd([_item(title="bad\x00title\nnext")], TARGETS)
    root = ET.fromstring(text)
    representation = root.find(".//{http://dashif.org/schema/2019/mpd4/}Representation")
    assert representation is not None
    assert representation.attrib["id"] == "badtitle next"
    assert parse_manifest(text, base_url=BASE).resolved_media() == [MEDIA]
