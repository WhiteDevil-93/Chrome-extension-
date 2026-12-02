"""PSSH / KID extraction across MP4 init, DASH MPD, and HLS."""

from __future__ import annotations

import base64
import struct
from uuid import UUID

from widepipe import extract_kids, pssh_from_mp4, pssh_from_mpd, pssh_from_hls, WIDEVINE_SYSTEM_ID

KID = UUID("00112233-4455-6677-8899-aabbccddeeff")


def _box(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I", 8 + len(body)) + kind + body


def _pssh(kids, version=1, system=WIDEVINE_SYSTEM_ID) -> bytes:
    body = bytes([version]) + b"\0\0\0" + system.bytes
    body += struct.pack(">I", len(kids))
    for kid in kids:
        body += kid.bytes
    body += struct.pack(">I", 0)
    return _box(b"pssh", body)


def test_mp4_init_pssh_extracts_the_kid():
    init = _box(b"moov", _pssh([KID]))
    records = pssh_from_mp4(init)
    assert len(records) == 1
    assert records[0].kids == (KID,)
    assert records[0].system_id == WIDEVINE_SYSTEM_ID
    assert extract_kids(init_bytes=init) == [KID]


def test_mp4_top_level_pssh_is_also_handled():
    assert extract_kids(init_bytes=_pssh([KID])) == [KID]


def test_malformed_box_length_is_clamped_not_followed_off_the_buffer():
    broken = struct.pack(">I", 0xFFFFFFF0) + b"pssh" + b"\0" * 24
    assert pssh_from_mp4(broken) == []  # must not raise or hang


def test_version_0_pssh_has_no_inline_kids():
    records = pssh_from_mp4(_pssh([], version=0))
    assert records[0].kids == ()


def test_dash_mpd_base64_pssh():
    raw = bytes([1]) + b"\0\0\0" + WIDEVINE_SYSTEM_ID.bytes
    raw += struct.pack(">I", 1) + KID.bytes + struct.pack(">I", 0)
    mpd = f'<MPD><Period><AdaptationSet><ContentProtection><cenc:pssh>{base64.b64encode(raw).decode()}</cenc:pssh></ContentProtection></AdaptationSet></Period></MPD>'
    assert extract_kids(mpd, kind="dash") == [KID]


def test_dash_mpd_full_pssh_box_is_accepted():
    """cenc:pssh carries a complete box per ISO/IEC 23001-7; a CDM library
    (pywidevine PSSH) only parses that shape, so the extractor must too."""
    mpd = ('<MPD><Period><AdaptationSet><ContentProtection><cenc:pssh>'
           + base64.b64encode(_pssh([KID])).decode()
           + '</cenc:pssh></ContentProtection></AdaptationSet></Period></MPD>')
    assert extract_kids(mpd, kind="dash") == [KID]


def test_dash_default_kid_attribute():
    mpd = f'<MPD><Period><ContentProtection cenc:default_KID="{KID}"/></Period></MPD>'
    assert extract_kids(mpd, kind="dash") == [KID]


def test_hls_keyid():
    playlist = f'#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,KEYID=0x{KID.hex},URI="skd://x"\nseg.ts\n'
    assert pssh_from_hls(playlist)[0].kids == (KID,)
    assert extract_kids(playlist, kind="hls") == [KID]


def test_duplicate_kids_across_sources_are_deduplicated():
    mpd = f'<MPD><ContentProtection cenc:default_KID="{KID}"/></MPD>'
    assert extract_kids(mpd, init_bytes=_pssh([KID]), kind="dash") == [KID]


def test_unknown_system_id_is_not_widevine():
    other = UUID("11111111-2222-3333-4444-555555555555")
    records = pssh_from_mp4(_pssh([KID], system=other))
    assert records[0].system_id == other
    from widepipe.pssh import widevine_only
    assert widevine_only(records) == []
