"""§9 gate 3: a traversal-shaped downloadRoot never escapes the hub root.

The protocol forbids absolute roots; `_dir` is the clamp. These pin the shapes
the gate asked about end to end: `a/../b`, an absolute spelling, and a drive
prefix all land inside the root, and the two spellings of the same relative
root agree on where they land.
"""
from pathlib import Path

from hub.disk import DiskManager


def test_traversal_shaped_root_lands_inside(tmp_path):
    disk = DiskManager(tmp_path)
    landed = disk._dir("a/../b")
    assert landed == tmp_path / "a" / "_" / "b"
    assert tmp_path in landed.parents or landed == tmp_path


def test_absolute_and_drive_spellings_are_clamped(tmp_path):
    disk = DiskManager(tmp_path)
    assert disk._dir("/etc") == tmp_path / "etc"
    assert disk._dir("D:/Windows") == tmp_path / "Windows"


def test_same_relative_root_spells_agree(tmp_path):
    disk = DiskManager(tmp_path)
    assert disk._dir("a/b") == disk._dir("a//b") == disk._dir("/a/b")


def test_empty_root_is_the_root(tmp_path):
    disk = DiskManager(tmp_path)
    assert disk._dir("") == tmp_path
    assert disk._dir(None) == tmp_path