"""Focused D59-D67 hub controls; synthetic names and queues, no live services."""

import asyncio

from hub.disk import DiskManager
from hub.jobs import JobManager, _folder_from_host, _host_of
from hub.telemetry import Telemetry


def test_site_folder_uses_canonical_page_host_and_explicit_metadata():
    assert _host_of("https://user:pass@WWW.Pornhub.COM.:443/watch") == "pornhub.com"
    assert _folder_from_host("sub.pornhub.com") == "PornHub"
    jobs = JobManager.__new__(JobManager)
    item = {
        "pageUrl": "https://user@www.pornhub.com/watch/1",
        "referer": "https://phncdn.example/media.mp4",
        "url": "https://xhcdn.example/media.mp4",
        "metadata": {},
    }
    assert jobs._site_folder(item) == "PornHub"
    assert jobs._site_folder({**item, "metadata": {"site": "SiteA"}}) == "SiteA"
    # The established sanitizer replaces '..' with '_' and removes '/'.
    assert jobs._site_folder({**item, "metadata": {"site": "../SiteA"}}) == "_SiteA"
    assert jobs._site_folder({
        **item, "metadata": {"site": "https://www.xhamster.com/watch/2"}
    }) == "XHamster"


def test_telemetry_gap_names_the_actual_dropped_range():
    telemetry = Telemetry(None)
    queue = asyncio.Queue(maxsize=3)
    telemetry._subscribers.append(queue)
    if hasattr(telemetry, "_subscriber_seq"):
        telemetry._subscriber_seq[queue] = 0
    for number in range(3):
        telemetry.emit({"type": "status", "number": number})
    telemetry.emit({"type": "status", "number": 3})

    gap = queue.get_nowait()
    assert gap == {
        "type": "telemetry-gap",
        "seq": 4,
        "previous": 3,
        "from": 1,
        "gap": True,
    }
    assert queue.empty()


def test_known_hint_suffixes_do_not_stack_or_disappear(tmp_path):
    disk = DiskManager(tmp_path)
    assert disk.resolve_final_name(
        "clip.webm", "https://cdn.test/clip.mp4", "item-1"
    ) == "clip.mp4"
    assert disk.resolve_final_name(
        "clip.m3u8", "https://cdn.test/no-suffix", "item-2"
    ) == "clip.mp4"
    assert disk.resolve_final_name(
        "clip.txt", "https://cdn.test/clip.mp4", "item-3"
    ) == "clip.txt.mp4"

    (tmp_path / "clip.mp4").write_bytes(b"already here")
    assert disk.resolve_final_name(
        "clip.webm", "https://cdn.test/clip.mp4", "item-4"
    ) == "clip (2).mp4"
