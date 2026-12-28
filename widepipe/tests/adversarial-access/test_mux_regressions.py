"""D12/D13 mux input-shape controls (synthetic boxes, not codec certification)."""
from __future__ import annotations

import pytest

from widepipe.muxer import MuxError, mux


def box(kind: bytes, payload: bytes = b"") -> bytes:
    return (8 + len(payload)).to_bytes(4, "big") + kind + payload


INIT = box(b"ftyp", b"1234") + box(b"moov", b"0" * 16)
FRAGMENT = box(b"styp", b"1234") + box(b"moof", b"0" * 16)


def test_json_error_body_is_not_muxed_as_media(tmp_path):
    with pytest.raises(MuxError, match="JSON"):
        mux([b'{"error":"synthetic"}'], tmp_path / "out.mp4")
    # Plain bytes remain the explicit synthetic-fixture contract.
    assert mux([b"synthetic-clear-bytes"], tmp_path / "synthetic.mp4").read_bytes() == b"synthetic-clear-bytes"


def test_fragment_only_is_refused_but_init_plus_fragment_is_joined(tmp_path):
    with pytest.raises(MuxError, match="without an init"):
        mux([FRAGMENT], tmp_path / "fragment.mp4")
    output = mux([INIT, FRAGMENT], tmp_path / "joined.mp4")
    assert output.read_bytes() == INIT + FRAGMENT
