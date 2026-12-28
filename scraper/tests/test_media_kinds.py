"""D66: one shared final-path-segment parser, with scraper compatibility maps."""

from pathlib import Path

import pytest

from scraper.detectors.base import (
    KIND_AUDIO,
    KIND_IMAGE,
    KIND_MANIFEST,
    KIND_VIDEO,
    media_kind,
)


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://media.test/clip.MP4?sig=.webm#fragment.mp3", KIND_VIDEO),
        ("https://media.test/clip.mp4/extra", None),
        ("https://media.test/clip.m3u8?token=1", KIND_MANIFEST),
        ("https://media.test/clip.ism", KIND_MANIFEST),
        ("https://media.test/clip.m4s", KIND_VIDEO),
        ("https://media.test/art.svg", KIND_IMAGE),
        ("https://media.test/anim.gif", KIND_IMAGE),
        ("https://media.test/song.opus#player", KIND_AUDIO),
        ("https://media.test/stream/42/80p", KIND_VIDEO),
        ("https://media.test/watch/42", None),
    ],
)
def test_media_kind_uses_the_shared_parser(url, expected):
    assert media_kind(url) == expected


def test_python_packages_carry_identical_shared_vocabulary():
    root = Path(__file__).resolve().parents[2]
    hub = (root / "hub" / "hub" / "media-kinds.json").read_bytes()
    widepipe = (root / "widepipe" / "widepipe" / "media-kinds.json").read_bytes()
    assert widepipe == hub
