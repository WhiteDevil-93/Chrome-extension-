"""mux wrapper: command building, dry-run, key masking, temp-dir cleanup."""

from __future__ import annotations

from pathlib import Path

import pytest
from widepipe.decrypt import _mask_keys

from widepipe import DecryptError, build_plan, decrypt_and_mux

KID = "00112233445566778899aabbccddeeff"
KEY = "ffeeddccbbaa99887766554433221100"


def test_plan_carries_the_key_count_without_executing(tmp_path):
    plan = decrypt_and_mux([(KID, KEY)], "<encrypted>", str(tmp_path / "out.mp4"),
                           dry_run=True)
    assert plan.dry_run is True
    assert plan.key_count == 1
    assert not (tmp_path / "out.mp4").exists()


def test_the_command_lines_use_mp4decrypt_and_ffmpeg():
    plan = build_plan([(KID, KEY)], "<encrypted>", "out.mp4", workdir="/tmp/w")
    assert plan.decrypt_argv[0] == "mp4decrypt"
    assert plan.mux_argv[0] == "ffmpeg"
    assert any(a.startswith("--key") for a in plan.decrypt_argv) or "--key" in plan.decrypt_argv


def test_key_hex_is_masked_in_the_described_plan():
    plan = build_plan([(KID, KEY)], "<encrypted>", "out.mp4")
    described = plan.describe()
    assert KEY not in repr(described)
    assert "[REDACTED]" in repr(described)


def test_mask_keys_hides_every_key_value():
    masked = _mask_keys(["mp4decrypt", "--key", f"{KID}:{KEY}", "in.mp4"])
    assert KEY not in repr(masked)
    assert "[REDACTED]" in repr(masked)


def test_empty_or_non_hex_keys_are_refused():
    with pytest.raises(DecryptError, match="empty KID or key"):
        build_plan([("", KEY)], "in", "out")
    with pytest.raises(DecryptError, match="not hex"):
        build_plan([(KID, "not-hex-zzzz")], "in", "out")


def test_real_execution_is_refused_when_tools_are_missing(tmp_path, monkeypatch):
    monkeypatch.setattr("widepipe.decrypt.shutil.which", lambda name: None)
    with pytest.raises(DecryptError, match="not found on PATH"):
        decrypt_and_mux([(KID, KEY)], "in.mp4", str(tmp_path / "out.mp4"), dry_run=False)


def test_execution_uses_a_runner_and_cleans_up_the_temp_dir(tmp_path, monkeypatch):
    calls = []
    seen_dirs = []

    def fake_run(argv, check=False, capture_output=False, shell=False):
        calls.append(argv)
        for part in argv:
            if "widepipe-" in str(part):
                seen_dirs.append(Path(str(part).split("clear.mp4")[0]))

        class Done:
            returncode = 0
        return Done()

    monkeypatch.setattr("widepipe.decrypt.shutil.which", lambda name: f"/usr/bin/{name}")
    plan = decrypt_and_mux([(KID, KEY)], "in.mp4", str(tmp_path / "out.mp4"),
                           dry_run=False, runner=fake_run, temp_parent=str(tmp_path))
    assert len(calls) == 2
    assert plan.dry_run is False
    for directory in seen_dirs:
        assert not directory.exists(), "TemporaryDirectory was not cleaned up"


def test_a_failing_subprocess_raises_and_still_cleans_up(tmp_path, monkeypatch):
    def fake_run(argv, check=False, capture_output=False, shell=False):
        class Done:
            returncode = 1
        return Done()

    monkeypatch.setattr("widepipe.decrypt.shutil.which", lambda name: f"/usr/bin/{name}")
    with pytest.raises(DecryptError, match="exited with 1"):
        decrypt_and_mux([(KID, KEY)], "in.mp4", str(tmp_path / "out.mp4"),
                        dry_run=False, runner=fake_run, temp_parent=str(tmp_path))
    assert not [p for p in tmp_path.iterdir() if p.name.startswith("widepipe-")]
