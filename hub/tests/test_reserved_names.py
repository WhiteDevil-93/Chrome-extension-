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
