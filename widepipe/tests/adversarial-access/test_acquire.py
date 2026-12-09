"""End-to-end acquire scaffolding: seam stop, plugin path, key handoff,
dry-run accounting, licence templating, and the no-leak guarantees.
"""

from __future__ import annotations

import base64
import importlib
import json
import os
import struct
import subprocess
import sys
from pathlib import Path
from uuid import UUID

import pytest
from stub_plugins import STUB_KEY, STUB_KEY_2
from widepipe.guardrails import GuardrailError
from widepipe.pssh import WIDEVINE_SYSTEM_ID
from widepipe.seams import NoDeviceConfigured, NoExecutorConfigured
from widepipe.targets import TargetDenied
from widepipe.urls import UrlError, render_licence_url

from conftest import VALID_COOKIE
from widepipe import Session, acquire

KID = UUID("00112233-4455-6677-8899-aabbccddeeff")


def _pssh_box(kid: UUID) -> bytes:
    body = bytes([1]) + b"\0\0\0" + WIDEVINE_SYSTEM_ID.bytes
    body += struct.pack(">I", 1) + kid.bytes + struct.pack(">I", 0)
    encoded = base64.b64encode(body).decode()
    return f"""<?xml version="1.0"?>
<MPD xmlns:cenc="urn:mpeg:cenc:2013" type="static">
  <Period><AdaptationSet>
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
      <cenc:pssh>{encoded}</cenc:pssh>
      <Laurl>/licence</Laurl>
    </ContentProtection>
    <Representation id="r0"><BaseURL>/segment/0.m4s</BaseURL></Representation>
  </AdaptationSet></Period>
</MPD>""".encode()


@pytest.fixture
def cfg(targets):
    targets["plugins"] = {
        "provider_path": "tests/adversarial-access/stub_plugins.py",
        "licence_client_path": "tests/adversarial-access/stub_plugins.py",
        "executor_path": "tests/adversarial-access/stub_plugins.py",
        "provider_entry_point": "",
        "licence_client_entry_point": "",
        "executor_entry_point": "",
    }
    targets["licence"] = {"url_template": "", "service_certificate_url": ""}
    return targets


@pytest.fixture
def manifest_server(state, targets):
    """Loopback server serving a manifest with a real PSSH/KID."""
    import conftest
    from conftest import start_server
    original = conftest.MPD
    conftest.MPD = _pssh_box(KID).decode()
    # The handler reads conftest.MPD at request time via module global.
    server = start_server(state)
    url = f"http://127.0.0.1:{server.server_address[1]}/manifest.mpd"
    yield url
    server.shutdown()
    server.server_close()
    conftest.MPD = original


def _session(origin):
    return Session(origin=origin, cookie_header=VALID_COOKIE, entitled=True)


def test_no_provider_registered_raises_at_the_seam(manifest_server, targets, tmp_path):
    with pytest.raises(NoDeviceConfigured):
        # resolve() is the seam; acquire() surfaces it rather than swallowing.
        from widepipe import resolve
        resolve("provider", targets, entry_points=[])


def test_acquire_is_dry_run_by_default_and_raises_without_plugins(manifest_server, targets, tmp_path):
    with pytest.raises(NoDeviceConfigured, match="no CdmProvider registered"):
        acquire(manifest_url=manifest_server, session=_session(manifest_server),
                targets=targets, output_path=tmp_path / "out.mp4",
                provider_override="none", client_override="none")


def test_stub_plugins_complete_the_path_and_hand_keys_to_the_mux_plan(
        manifest_server, cfg, tmp_path):
    from widepipe import acquire as do_acquire
    result = do_acquire(
        manifest_url=manifest_server, session=_session(manifest_server),
        targets=cfg, output_path=tmp_path / "out.mp4",
    )
    assert result.ok is True, result.reason
    assert "target-allowlisted" in result.stages
    assert "session-validated" in result.stages
    assert "kids-extracted:1" in result.stages
    assert "device-provided" in result.stages
    assert "licence-acquired" in result.stages
    assert "mux-plan-built" in result.stages
    assert result.dry_run is True
    assert result.kids == [str(KID)]
    assert result.key_count == 2  # stub returns two canned keys per KID
    assert result.keys == [(KID.hex, STUB_KEY), (KID.hex, STUB_KEY_2)]
    assert result.keys == [tuple(pair) for pair in result.keys]
    assert result.plan["keyCount"] == 2
    assert result.plan["dryRun"] is True


def test_dry_run_acquire_leaves_no_workdir_behind(manifest_server, cfg, tmp_path):
    """build_plan mkdtemps a per-call workdir; in a plan-only acquire nobody
    owns it — a batch run leaked one empty directory per item."""
    import glob
    import tempfile
    pattern = str(Path(tempfile.gettempdir()) / "widepipe-clear-*")
    before = set(glob.glob(pattern))
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    assert result.ok is True, result.reason
    after = set(glob.glob(pattern))
    assert after - before == set(), f"plan-only acquire leaked: {sorted(after - before)}"


def test_key_hex_never_appears_in_the_result_or_its_log(
        manifest_server, cfg, tmp_path):
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    log = repr(result.as_log())
    assert STUB_KEY not in log
    assert "ffeeddcc" not in log
    assert VALID_COOKIE not in log


def test_licence_url_templating_renders_and_stays_allowlisted(targets):
    url = render_licence_url("http://127.0.0.1:9/licence?kid={kid_hex}",
                             kid=KID, manifest_url="http://127.0.0.1:9/manifest.mpd",
                             targets=targets)
    assert KID.hex in url


def test_licence_template_rejects_expression_fields(targets):
    with pytest.raises(UrlError, match="unsupported licence URL fields"):
        render_licence_url("http://127.0.0.1:9/{kid.__class__}", kid=KID,
                           manifest_url="http://127.0.0.1:9/m.mpd", targets=targets)


def test_licence_template_cannot_render_a_foreign_origin(targets):
    with pytest.raises(TargetDenied):
        render_licence_url("https://paid-service.example/licence?kid={kid}",
                           kid=KID, manifest_url="http://127.0.0.1:9/m.mpd",
                           targets=targets)


def test_templated_licence_url_reaches_the_plugin_context(manifest_server, cfg, tmp_path):
    cfg["licence"]["url_template"] = "http://127.0.0.1:9/licence?kid={kid_hex}"
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4",
                     provider_override="stub_plugins:StubCdmProvider",
                     client_override="stub_plugins:StubLicenceClient")
    assert result.ok is True, result.reason
    assert result.plan["keyCount"] == 2


def test_service_certificate_url_is_fetched_and_passed_through(
        manifest_server, cfg, tmp_path, monkeypatch):
    cfg["licence"]["service_certificate_url"] = f"{manifest_server.rsplit('/', 1)[0]}/manifest.mpd"
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    assert result.ok is True, result.reason
    assert "service-certificate-fetched" in result.stages


def test_a_dynamic_manifest_aborts_before_the_device_seam(
        manifest_server, cfg, tmp_path, monkeypatch):
    import importlib
    mod = importlib.import_module("widepipe.acquire")
    original = mod.request

    def dynamic(method, url, headers=None, **kwargs):
        if url.endswith("/manifest.mpd"):
            return 200, {"Content-Type": "application/dash+xml"}, \
                b'<MPD type="dynamic"><Period/></MPD>'
        return original(method, url, headers=headers, **kwargs)

    monkeypatch.setattr(mod, "request", dynamic)
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4")
    assert result.ok is False
    assert "unbounded stream" in result.reason
    assert "device-provided" not in result.stages


def test_a_foreign_manifest_url_never_reaches_the_seam(targets, tmp_path):
    result = acquire(manifest_url="https://paid-service.example/manifest.mpd",
                     session=Session(origin="https://paid-service.example",
                                     cookie_header=VALID_COOKIE, entitled=True),
                     targets=targets, output_path=tmp_path / "out.mp4")
    assert result.ok is False
    assert "not in allowlist" in result.reason
    assert result.stages == []


def test_caller_licence_url_and_pssh_reach_the_client_plugin(
        manifest_server, cfg, tmp_path, monkeypatch):
    """The extension's captured licence URL and PSSH travel to the plugin.

    A browser-driven exchange already knows both from the page; a plugin that
    is only handed the KID has to re-guess them. The URL still passes the
    allowlist and wins over every config/manifest declaration.
    """
    plugin = tmp_path / "recplugin.py"
    plugin.write_text(
        "from widepipe.seams import Device, SignedMessage\n"
        "SEEN = {}\n"
        "class P:\n"
        "    def provide(self): return Device(handle='rec', label='rec')\n"
        "class C:\n"
        "    def acquire(self, challenge, kid, ctx):\n"
        "        SEEN['url'] = ctx.licence_url\n"
        "        SEEN['pssh'] = (ctx.metadata or {}).get('pssh_b64')\n"
        "        return SignedMessage(keys=((kid.hex, '00' * 16),))\n"
        "PROVIDER = P()\n"
        "CLIENT = C()\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    caller_url = manifest_server.replace("/manifest.mpd", "/licence?from=caller")
    result = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                     targets=cfg, output_path=tmp_path / "out.mp4",
                     provider_override="recplugin:PROVIDER",
                     client_override="recplugin:CLIENT",
                     licence_url=caller_url, pssh_b64="PSSH-BOX-B64")
    assert result.ok is True, result.reason
    seen = importlib.import_module("recplugin").SEEN
    assert seen["url"] == caller_url
    assert seen["pssh"] == "PSSH-BOX-B64"


def test_empty_gate_path_skips_the_entitlement_probe(manifest_server, cfg, tmp_path):
    """A browser caller has no /entitlement endpoint to probe; the manifest
    fetch and licence POST then carry the credential and are the gate."""
    blocked = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                      targets=cfg, output_path=tmp_path / "out.mp4",
                      gate_path="/guessed/1")
    assert blocked.ok is False
    assert "404" in (blocked.reason or "")
    allowed = acquire(manifest_url=manifest_server, session=_session(manifest_server),
                      targets=cfg, output_path=tmp_path / "out.mp4", gate_path="")
    assert allowed.ok is True, allowed.reason


def test_cli_emit_keys_matches_the_native_host_contract(manifest_server, tmp_path):
    """What host.js actually runs: `python -m widepipe acquire ... --emit-keys`.

    The last stdout line has to carry keys/content_keys in the widevine.py
    shape, including the type field the host's no-CONTENT-key guard reads.
    """
    root = Path(__file__).resolve().parents[2]
    # Plugin paths resolve against the package root (acquire passes no
    # targets_path), which is why the suite-relative spelling is used here.
    (tmp_path / "targets.toml").write_text(
        'version = 1\n'
        '[allow]\nloopback = ["127.0.0.1"]\n'
        '[[dev]]\nhost = "127.0.0.1"\nauth_required = false\n'
        '[plugins]\nprovider_path = "tests/adversarial-access/stub_plugins.py"\n'
        'licence_client_path = "tests/adversarial-access/stub_plugins.py"\n',
        encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, "-m", "widepipe", "acquire", manifest_server,
         "--targets", str(tmp_path / "targets.toml"),
         "--header", f"Cookie: {VALID_COOKIE}",
         "--gate", "", "--emit-keys"],
        cwd=str(root), capture_output=True, text=True, timeout=120,
        env={**os.environ, "PYTHONPATH": str(root)})
    assert proc.returncode == 0, proc.stderr
    last = json.loads(proc.stdout.strip().splitlines()[-1])
    assert last["ok"] is True
    assert last["dryRun"] is True
    assert last["content_keys"] == [STUB_KEY, STUB_KEY_2]
    assert [k["key"] for k in last["keys"]] == [STUB_KEY, STUB_KEY_2]
    assert {k["type"] for k in last["keys"]} == {"CONTENT"}
    assert all(len(k["kid"]) == 32 for k in last["keys"])


def test_execute_runs_the_registered_executor(manifest_server, cfg, tmp_path, monkeypatch):
    monkeypatch.setenv("WIDEPIPE_EXECUTE", "1")
    monkeypatch.setenv("WIDEPIPE_ENABLE_LIVE_PATH", "1")
    output = tmp_path / "out.mp4"
    result = acquire(
        manifest_url=manifest_server, session=_session(manifest_server),
        targets=cfg, output_path=output, input_path=str(tmp_path / "encrypted.mp4"),
        execute=True,
    )
    assert result.ok is True, result.reason
    assert result.executed is True
    assert "mux-executed" in result.stages
    assert result.execution == {"ok": True, "steps": ["stub: exit=0"],
                                "output": str(output), "reason": ""}
    assert result.output == str(output)
    assert STUB_KEY not in repr(result.as_log())


def test_execute_without_an_executor_is_a_seam_error(manifest_server, cfg, tmp_path, monkeypatch):
    import glob
    import tempfile
    monkeypatch.setenv("WIDEPIPE_EXECUTE", "1")
    monkeypatch.setenv("WIDEPIPE_ENABLE_LIVE_PATH", "1")
    cfg["plugins"]["executor_path"] = ""
    # The seam misses after build_plan made its workdir and before any
    # executor takes ownership: the directory must not leak behind the raise.
    pattern = str(Path(tempfile.gettempdir()) / "widepipe-clear-*")
    before = set(glob.glob(pattern))
    with pytest.raises(NoExecutorConfigured, match="no Executor registered"):
        acquire(
            manifest_url=manifest_server, session=_session(manifest_server),
            targets=cfg, output_path=tmp_path / "out.mp4",
            input_path=str(tmp_path / "encrypted.mp4"), execute=True,
        )
    after = set(glob.glob(pattern))
    assert after - before == set(), f"seam miss leaked a workdir: {sorted(after - before)}"


def test_execute_needs_both_opt_ins(manifest_server, cfg, tmp_path, monkeypatch):
    monkeypatch.delenv("WIDEPIPE_EXECUTE", raising=False)
    monkeypatch.delenv("WIDEPIPE_ENABLE_LIVE_PATH", raising=False)
    with pytest.raises(GuardrailError, match="WIDEPIPE_EXECUTE"):
        acquire(
            manifest_url=manifest_server, session=_session(manifest_server),
            targets=cfg, output_path=tmp_path / "out.mp4",
            input_path=str(tmp_path / "encrypted.mp4"), execute=True,
        )
    monkeypatch.setenv("WIDEPIPE_EXECUTE", "1")
    with pytest.raises(GuardrailError, match="WIDEPIPE_ENABLE_LIVE_PATH"):
        acquire(
            manifest_url=manifest_server, session=_session(manifest_server),
            targets=cfg, output_path=tmp_path / "out.mp4",
            input_path=str(tmp_path / "encrypted.mp4"), execute=True,
        )


def test_execute_refuses_a_dry_run_with_no_keys(manifest_server, cfg, tmp_path, monkeypatch):
    monkeypatch.setenv("WIDEPIPE_EXECUTE", "1")
    monkeypatch.setenv("WIDEPIPE_ENABLE_LIVE_PATH", "1")
    cfg["plugins"]["licence_client_path"] = (
        "tests/adversarial-access/empty_licence_plugin.py")
    result = acquire(
        manifest_url=manifest_server, session=_session(manifest_server),
        targets=cfg, output_path=tmp_path / "out.mp4",
        input_path=str(tmp_path / "encrypted.mp4"), execute=True,
    )
    assert result.ok is False
    assert "execute needs content keys" in result.reason


def test_batch_continues_on_failure_and_summarises(manifest_server, tmp_path):
    """Two items + one unparseable line; no licence server is contacted."""
    root = Path(__file__).resolve().parents[2]
    targets = tmp_path / "targets.toml"
    targets.write_text(
        '[allow]\nloopback = ["127.0.0.1"]\n'
        '[[dev]]\nhost = "127.0.0.1"\nauth_required = false\n'
        '[plugins]\nprovider_path = "tests/adversarial-access/stub_plugins.py"\n'
        'licence_client_path = "tests/adversarial-access/stub_plugins.py"\n'
        'executor_path = "tests/adversarial-access/stub_plugins.py"\n',
        encoding="utf-8")
    batch = tmp_path / "batch.txt"
    batch.write_text(
        "# one good, one unreachable, one unparseable\n"
        f"{manifest_server}\n"
        "http://127.0.0.1:1/nope.mpd\n"
        "not-a-url\n",
        encoding="utf-8")
    log = tmp_path / "run.jsonl"

    proc = subprocess.run(
        [sys.executable, "-m", "widepipe", "acquire", "--batch", str(batch),
         "--targets", str(targets), "--gate", "", "--header", f"Cookie: {VALID_COOKIE}",
         "--batch-log", str(log),
         "--output", str(tmp_path / "out.mp4")],
        cwd=str(root), capture_output=True, text=True, timeout=120,
        env={**os.environ, "PYTHONPATH": str(root)})
    assert proc.returncode == 1, proc.stderr
    summary = json.loads(proc.stdout.strip().splitlines()[-1])
    assert summary == {
        "total": 3, "acquired": 1, "failed": 1, "skipped": 1, "ok": False,
        "log": str(log),
        "skippedItems": [{"item": "not-a-url",
                          "reason": "not a URL and no batch service URL"}],
    }
    records = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert [record["index"] for record in records] == [1, 2]
    assert records[0]["ok"] is True
    assert records[1]["ok"] is False
