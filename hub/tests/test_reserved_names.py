"""RT-011: an extensionless reserved stem must not land as a device-named file.

`resolve_final_name` appends an underscore to an extensionless stem that is a
Windows device name (CON, NUL, COM1, ...), because such a file is openable by
no cmd-core tool (certutil, type, copy). A reserved stem WITH an extension
(CON.mp4) is an ordinary filename and is left alone.
"""


def test_extensionless_reserved_stem_is_remapped(tmp_hub, pair_token):
    dm = tmp_hub.disk
    url = "https://x.test/media"  # extensionless -> guess_extension() == ''
    for stem in ("CON", "NUL", "PRN", "AUX", "COM1", "LPT1"):
        name = dm.resolve_final_name(stem, url, f"i-{stem}")
        assert name == f"{stem}_", f"{stem} extensionless should remap, got {name!r}"
    # the bare device name must never survive
    assert dm.resolve_final_name("CON", url, "i-con") != "CON"
    # a reserved stem WITH an extension is untouched
    assert dm.resolve_final_name("CON.mp4", url, "i-conext") == "CON.mp4"
    # an ordinary name is untouched
    assert dm.resolve_final_name("clip", url, "i-clip") == "clip"


def test_remapped_stem_still_dedupes_against_an_existing_file(tmp_hub, pair_token):
    """RT-011 collision: the remap must not clobber. A remapped 'CON' -> 'CON_'
    or an already-underscored 'con_' that collides with an existing file still
    gets the normal (2) counter, and a name that merely looks reserved ('_CON',
    'con_') is not remapped again."""
    dm = tmp_hub.disk
    url = "https://x.test/media"
    # names that are not themselves reserved are left as-is
    assert dm.resolve_final_name("_CON", url, "i-uc") == "_CON"
    assert dm.resolve_final_name("con_", url, "i-lc") == "con_"
    # an existing file forces the dedupe counter instead of a clobber
    import os
    (dm.root / "con_").write_bytes(b"x")
    assert dm.resolve_final_name("con_", url, "i-collide") == "con_ (2)"
