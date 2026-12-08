"""Executor seam: masking, cleanup, and a real CENC decrypt/mux."""

from __future__ import annotations

import importlib.util
import os
import shutil
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

import pytest
from widepipe.decrypt import build_plan
from widepipe.seams import AcquireContext, Executor

ROOT = Path(__file__).resolve().parents[2]
REPO = ROOT.parent
PLUGIN_PATH = ROOT / "plugins" / "mp4decrypt_executor.py"
FIXTURE_DIR = REPO / "fixtures" / "cenc"
KID_HEX = "00112233445566778899aabbccddeeff"
KEY_HEX = "00112233445566778899aabbccddeeff"
KID = UUID(KID_HEX)


def _load_plugin():
    spec = importlib.util.spec_from_file_location("mp4decrypt_executor_under_test", PLUGIN_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _ctx(tmp_path: Path) -> AcquireContext:
    return AcquireContext(
        manifest_url="http://127.0.0.1/manifest.mpd",
        licence_url="http://127.0.0.1/licence",
        kid=KID, session_headers={}, dry_run=False, targets={},
        metadata={"output_path": str(tmp_path / "out.mp4")},
    )


def _mdat(path: Path) -> bytes:
    """Concatenate top-level mdat payloads. Container metadata is not compared."""
    import struct

    data = path.read_bytes()
    offset = 0
    chunks: list[bytes] = []
    while offset + 8 <= len(data):
        size = struct.unpack(">I", data[offset:offset + 4])[0]
        kind = data[offset + 4:offset + 8]
        header = 8
        if size == 1:
            size = struct.unpack(">Q", data[offset + 8:offset + 16])[0]
            header = 16
        elif size == 0:
            size = len(data) - offset
        if size < header:
            break
        if kind == b"mdat":
            chunks.append(data[offset + header:offset + size])
        offset += size
    return b"".join(chunks)


@pytest.fixture(autouse=True)
def _opt_ins(monkeypatch):
    monkeypatch.setenv("WIDEPIPE_ENABLE_LIVE_PATH", "1")
    monkeypatch.setenv("WIDEPIPE_EXECUTE", "1")


def test_plugin_satisfies_the_executor_protocol():
    module = _load_plugin()
    assert isinstance(module.EXECUTOR, Executor)


def test_every_step_masks_the_content_key(tmp_path):
    module = _load_plugin()
    work = tmp_path / "work"
    work.mkdir()
    output = tmp_path / "out.mp4"
    plan = SimpleNamespace(
        decrypt_argv=["python", "-c", f"print('{KEY_HEX}')"],
        mux_argv=["python", "-c",
                  f"open(r'{output}', 'wb').write(b'x')"],
        workdir=str(work),
    )
    result = module.EXECUTOR.execute(plan, [(KID_HEX, KEY_HEX)], _ctx(tmp_path))
    assert result.ok is True, result.reason
    joined = "\n".join(result.steps)
    assert KEY_HEX not in joined
    assert "[REDACTED]" in joined
    assert not work.exists()


def test_failure_removes_the_workdir(tmp_path):
    module = _load_plugin()
    work = tmp_path / "work"
    work.mkdir()
    plan = SimpleNamespace(
        decrypt_argv=["python", "-c", "raise SystemExit(2)"],
        mux_argv=["python", "-c", "pass"],
        workdir=str(work),
    )
    result = module.EXECUTOR.execute(plan, [(KID_HEX, KEY_HEX)], _ctx(tmp_path))
    assert result.ok is False
    assert "exited 2" in result.reason
    assert not work.exists()


def _tool(env_name: str, name: str) -> str | None:
    found = os.environ.get(env_name) or shutil.which(name)
    if found:
        return found
    if name == "mp4decrypt":
        candidate = Path(r"C:\AI-Apps\Bento4\mp4decrypt.exe")
        if candidate.is_file():
            return str(candidate)
    return None


def test_cenc_fixture_decrypts_to_the_same_media_bytes(tmp_path, monkeypatch):
    """The real plan, both subprocesses, and the fixture's clear mdat as oracle.

    The output is placed inside the workdir on purpose: the executor keeps a
    workdir whose output lives in it, so the intermediate clear.mp4 survives
    for the byte comparison.
    """
    mp4decrypt = _tool("WIDEPIPE_MP4DECRYPT", "mp4decrypt")
    ffmpeg = _tool("WIDEPIPE_FFMPEG", "ffmpeg")
    if not mp4decrypt or not ffmpeg:
        pytest.skip("mp4decrypt/ffmpeg not installed")
    monkeypatch.setenv("WIDEPIPE_MP4DECRYPT", mp4decrypt)
    monkeypatch.setenv("WIDEPIPE_FFMPEG", ffmpeg)

    work = tmp_path / "work"
    work.mkdir()
    output = work / "out.mp4"
    plan = build_plan(
        [(KID_HEX, KEY_HEX)],
        str(FIXTURE_DIR / "sample-cenc.mp4"),
        str(output),
        workdir=str(work),
    )
    ctx = AcquireContext(
        manifest_url="http://127.0.0.1/manifest.mpd",
        licence_url="http://127.0.0.1/licence", kid=KID,
        session_headers={}, dry_run=False, targets={},
        metadata={"output_path": str(output)},
    )
    result = _load_plugin().EXECUTOR.execute(plan, [(KID_HEX, KEY_HEX)], ctx)
    assert result.ok is True, result.reason
    assert output.is_file()

    clear = FIXTURE_DIR / "sample-clear.mp4"
    assert _mdat(work / "clear.mp4") == _mdat(clear)
    assert _mdat(output) == _mdat(clear)
