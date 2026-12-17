"""Hub entry — tray + server + login item.

Design doc: hub-design.md §H6 + §7b.
Tray: pystray — tooltip carries the current nonce, icon shows hub state,
menu has a quit button. Runs on the main thread (blocking); uvicorn runs in
a daemon thread.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Optional

import uvicorn

from . import __version__, bootlog, egress
from .app import make_app
from .auth import AuthManager, new_nonce, new_token
from .db import HubDB
from .disk import DiskManager
from .telemetry import Telemetry

# Child consoles allocate a visible window when the parent is windowless
# pythonw (tray/desktop) — every icacls in the ACL walk flashed one. The
# getattr keeps POSIX imports of this module working.
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

REPO_ROOT = Path(__file__).resolve().parents[2]

DEFAULT_PORT = 18789
PORT_FALLBACK_RANGE = range(18789, 18796)


# The shared-secret token lives in the OS credential store (Windows Credential
# Manager via keyring), never in config.json. Precedence at startup:
# ABLIERATED_HUB_TOKEN (CI, one-off runs) > keychain > a token still sitting in
# config.json (migrated in once, then gone from the file) > fresh generation.
HUB_TOKEN_SERVICE = "ablierated-hub"
HUB_TOKEN_ACCOUNT = "token"


def _keychain_get() -> Optional[str]:
    try:
        import keyring
        return keyring.get_password(HUB_TOKEN_SERVICE, HUB_TOKEN_ACCOUNT)
    except Exception as e:
        print(f"hub: keychain read failed: {e}", file=sys.stderr)
        return None


def _keychain_set(token: str) -> bool:
    try:
        import keyring
        keyring.set_password(HUB_TOKEN_SERVICE, HUB_TOKEN_ACCOUNT, token)
        return True
    except Exception as e:
        print(f"hub: keychain write failed: {e}", file=sys.stderr)
        return False


def load_config(path: Path, root_dir: Optional[str] = None) -> dict:
    """Load or create hub/config.json. The token comes from the OS credential
    store, never from this file; nonce and port are recorded here. Port is
    the winner recorded at startup."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try:
            cfg = json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
            cfg = {}
    else:
        cfg = {}

    env_token = os.environ.get("ABLIERATED_HUB_TOKEN", "")
    disk_token = cfg.pop("token", None)
    token = env_token or _keychain_get() or disk_token or new_token()
    if not env_token and _keychain_get() != token:
        # Migrate a disk token in, or remember a generated one. A failed write
        # is loud but not fatal: the token still works for this process.
        if not _keychain_set(token):
            print("hub: WARNING: the token is not in the credential store and "
                  "is not written to config.json; after a restart it will be "
                  "regenerated and every paired client must re-pair.",
                  file=sys.stderr)
    cfg["token"] = token
    cfg.setdefault("nonce", new_nonce())
    cfg.setdefault("paired_origin", None)
    cfg.setdefault("paired_origins", [])
    cfg.setdefault("root_dir", root_dir or _default_root())
    cfg.setdefault("port", DEFAULT_PORT)
    cfg.setdefault("keep_failed_parts", False)
    # RT-RETAIN: how long terminal item rows survive. 0 keeps the whole history;
    # the hub used to have no way to say that and started deleting it after 7 days.
    cfg.setdefault("retention_days", 7)
    cfg.setdefault("widepipe", {
        "enabled": False,
        "python": "python",
        "root": "",
        "engines": {},
    })
    return cfg


def _acl_is_tight(path: Path) -> bool:
    """True when the DACL already has the owner and no broad principal.

    Rewriting a DACL on every boot churns it and logs for nothing. Read it and
    decide first; an error or an unreadable path counts as not tight so the
    apply still runs."""
    try:
        out = subprocess.run(["icacls", str(path)], capture_output=True,
                             text=True, errors="replace", timeout=10,
                             creationflags=_NO_WINDOW).stdout
    except Exception:
        return False
    if not out:
        return False
    if "Authenticated Users" in out or "BUILTIN\\Users" in out:
        return False
    if "(I)" in out:
        return False
    user = os.environ.get("USERNAME") or ""
    flat = out.replace(" ", "")
    # Owner plus the two service principals; a directory ACE carries
    # (OI)(CI) between the name and the right.
    return (bool(user) and f"{user}:" in flat and "(F)" in flat
            and "SYSTEM:" in flat and "Administrators:" in flat)


def _tighten_acl(path: Path) -> None:
    """Windows ACL equals "only this user" for a file os.chmod cannot touch.

    On an SMB/UNC share the parent's inherited ACEs hand every Authenticated
    User read access, so a 0600 from os.chmod (a no-op on Windows) still leaves
    the hub token, the sealed cookie jar and the signing key readable by any
    other local account. /inheritance:r with a single grant to the current
    user cuts the inherited ACEs; os.chmod stays as the POSIX path.

    Idempotent: a path that is already tight is left alone. A directory gets
    (OI)(CI) so files created under it inherit the tight DACL. Inheritance is
    not retroactive, and bypass traverse checking lets a known path open under
    the old file ACL, so existing children are tightened too — including when
    this directory's own DACL is already tight."""
    try:
        on_disk = path.is_dir() if hasattr(path, "is_dir") else False
        if os.name != "nt":
            os.chmod(path, 0o700 if on_disk else 0o600)
            return
        # icacls follows a link and would rewrite the target, which may sit
        # outside this tree. Don't walk through one either — that cycles.
        if hasattr(path, "is_symlink") and path.is_symlink():
            return
        if not _acl_is_tight(path):
            user = os.environ.get("USERNAME") or ""
            if not user:
                return
            qual = "(OI)(CI)" if on_disk else ""
            # Owner plus the service principals, same shape the ACL script uses.
            grants = [f"{user}:{qual}F", f"SYSTEM:{qual}F", f"Administrators:{qual}F"]
            # inheritance:r cuts what the parent hands down; the explicit remove
            # covers an ACE someone granted by hand (and the share's own copy,
            # which is explicit on this box). Both before the owner grant, so a
            # stale broad ACE cannot ride along.
            subprocess.run(
                ["icacls", str(path), "/inheritance:r",
                 "/remove:g", "*S-1-5-11", "*S-1-5-32-545"],
                capture_output=True, check=False, timeout=10,
                creationflags=_NO_WINDOW,
            )
            subprocess.run(
                ["icacls", str(path), "/grant:r", *grants],
                capture_output=True, check=False, timeout=10,
                creationflags=_NO_WINDOW,
            )
        if on_disk:
            for child in path.iterdir():
                _tighten_acl(child)
    except Exception as e:
        print(f"hub: could not restrict permissions on {path}: {e}", file=sys.stderr)


def _tighten_data_dirs(cfg: dict) -> None:
    """RT-004/005: the library root and keys/ are the hub's own data.

    Both inherit the share default (Authenticated Users: Modify), so every
    local account can rewrite a download or lift a device blob. A failure here
    must not stop the hub booting — it is hardening, not a dependency."""
    targets = [Path(cfg.get("root_dir") or "")]
    try:
        targets.append(Path(__file__).resolve().parent.parent.parent / "keys")
    except Exception:
        pass
    for target in targets:
        if not str(target):
            continue
        try:
            _tighten_acl(target)
        except Exception as e:
            print(f"hub: ACL not applied to {target}: {e}", file=sys.stderr)


def save_config(path: Path, cfg: dict) -> None:
    # The token rides in cfg for the process's life but never touches disk.
    on_disk = {k: v for k, v in cfg.items() if k != "token"}
    path.write_text(json.dumps(on_disk, indent=2), encoding="utf-8")
    _tighten_acl(path)


def socks_from_config(cfg: dict) -> Optional[str]:
    """The Tor route config.json may carry ("socks_proxy": "127.0.0.1:9050").

    Without a route every .onion item a client enqueues dies on DNS at the
    worker, so a plain `python -m hub` start should have one without a flag.
    Returns the trimmed address or None; the flag (--socks-proxy) still wins
    because it lands in the environment first.
    """
    raw = cfg.get("socks_proxy")
    text = str(raw).strip() if raw else ""
    return text or None


def hidden_pull_guard(cfg: dict, environ) -> list:
    """Refuse the one egress shape that leaks, and pin the hop hidden_pull forbids.

    hidden_pull is the operator's promise (2026-12-14) that clearnet bytes ride the
    exit. Two facts follow, and neither was enforced until now: a boot with the
    promise on and no exit named anywhere does not slow the fetch down, it sends
    every clearnet byte over the home line — the leak the promise exists to prevent —
    so it is a refusal, not the warning this function replaced. And the direct hop is
    a disclosure, not a retry, when hidden_pull is on: `_attempts_for`
    (lane2_direct.py) already defaults it off from the same flag, but an
    ABL_HUB_DIRECT_FALLBACK=1 in the environment re-opened it and the hub would
    quietly leak on the second hop of any Cloudflare 403. hidden_pull wins; the knob
    comes back by turning hidden_pull off.

    Returns the lines boot_server prints and mutates `environ` for the pin, so the
    policy is testable without booting a server. The flag words come from hub.egress,
    which owns them — boot_server having its own copy of the true-words is how
    posture starts lying about the network.
    """
    lines = []
    if not egress._flag(environ, egress.HIDDEN_ENV):
        return lines
    if not (socks_from_config(cfg) or environ.get(egress.SOCKS_ENV)):
        raise SystemExit(
            "[hub] hidden_pull is on but no socks_proxy is configured — refusing to "
            "boot: every clearnet fetch would leave through the home line. Set "
            "\"socks_proxy\" in config.json (or ABL_HUB_SOCKS_PROXY) and restart, or "
            "set \"hidden_pull\": false to accept the home line explicitly.")
    if egress._flag(environ, egress.FALLBACK_ENV):
        environ[egress.FALLBACK_ENV] = "0"
        lines.append("ABL_HUB_DIRECT_FALLBACK pinned to 0: hidden_pull is on, "
                     "direct hop is a disclosure")
    return lines


def _socks_probe(socks_addr: str, timeout: float = 20.0) -> str:
    """One HEAD through the exit's own SOCKS5 resolver; returns the status line.

    PySocks is used because bare urllib does not speak SOCKS — `socks5h://` is a
    requests-ism, not a stdlib URL scheme — and `rdns=True` is the socks5h half, so
    the hostname resolves at the exit and not at home. The target is chosen for
    being tiny and stable: the fact under test is the handshake and the exit's
    resolver, so a 403 from any host still proves the circuit.
    """
    import socks
    host, _, port = socks_addr.partition(":")
    port = int(port or 1080)
    handle = socks.socksocket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        handle.set_proxy(socks.SOCKS5, host, port, rdns=True)  # rdns=True = socks5h
        handle.settimeout(timeout)
        handle.connect(("check.torproject.org", 80))
        handle.sendall(b"HEAD / HTTP/1.0\r\nHost: check.torproject.org\r\n\r\n")
        data = handle.recv(256)
    finally:
        handle.close()
    return data.split(b"\r\n", 1)[0].decode("ascii", "replace") if data else "(no response)"


def _egress_selftest(socks_addr: str, timeout: float = 20.0) -> str:
    """One line about whether the configured exit answers at all. Never raises.

    A dead daemon, a wrong port and a Tor still building its first circuit all land
    here, at boot, instead of as a SOCKS failure on the first real download. It is a
    WARNING and not a refusal: unlike an absent socks_proxy (a config contradiction),
    a late daemon is transient, and refusing boot would take the queue and the
    console down with it. RT-PROXYDOWN names the dead hop per item until it recovers.
    """
    try:
        status_line = _socks_probe(socks_addr, timeout=timeout)
    except Exception as error:  # noqa: BLE001 - boot must not die on a probe
        return (f"[hub] WARNING egress self-test: exit {socks_addr} did not answer "
                f"({type(error).__name__}: {error}) — hidden_pull is on but nothing "
                f"was proven; items will file proxy-down until the daemon is up")
    return (f"[hub] egress self-test: exit {socks_addr} answered '{status_line}' "
            f"through SOCKS5h (rdns) — circuit live")


def _config_hash_check(db: "HubDB", cfg: dict) -> None:
    """Record a hash of the egress-relevant config keys at boot.

    The ACL locks config.json to the operator + SYSTEM, but a local admin can
    still edit it. This stores a SHA-256 of the egress knobs (socks_proxy,
    hidden_pull, direct_fallback, port) in hub.db's config table so a flip
    between restarts is visible without diffing by hand. Prints a line when
    the hash changes from the last boot.
    """
    keys = ("socks_proxy", "hidden_pull", "direct_fallback", "port")
    # RT-EGRESS-TRUTH: widepipe belongs in an egress hash even though it is not a
    # proxy knob, because it decides whether the bytes go out a socket the hub owns
    # at all (lane3_widepipe.py:322-327 — the engine and its segment fetcher open
    # their own sockets, unproxied). Measured while writing this: config.json read
    # widepipe.enabled=false / engines={} while 15 rows carried route='engine' and
    # four were downloading that way — so the knob moves without any of the four
    # keys above noticing.
    widepipe = cfg.get("widepipe") or {}
    snapshot = {key: cfg.get(key) for key in keys}
    snapshot["widepipe_enabled"] = bool(widepipe.get("enabled"))
    snapshot["widepipe_engines"] = len(widepipe.get("engines") or {})
    digest = hashlib.sha256(
        json.dumps(snapshot, sort_keys=True).encode("utf-8")).hexdigest()[:16]
    try:
        prev = db.config_get("egress_config_hash")
        db.config_set("egress_config_hash", digest)
        if prev and prev != digest:
            print(f"[hub] CONFIG CHANGED: egress knobs hash {prev} -> {digest} "
                  f"(socks_proxy={snapshot['socks_proxy']}, "
                  f"hidden_pull={snapshot['hidden_pull']}, "
                  f"direct_fallback={snapshot['direct_fallback']}, "
                  f"widepipe={snapshot['widepipe_enabled']}/"
                  f"{snapshot['widepipe_engines']} engines)")
        else:
            print(f"[hub] egress config hash: {digest} (unchanged)" if prev
                  else f"[hub] egress config hash recorded: {digest}")
    except Exception as e:
        # Never block boot on the audit trail.
        print(f"[hub] config-hash check skipped: {e}", file=sys.stderr)


def acquire_db_lock(db_path: Path):
    """Exclusive lock on one hub.db, held for the life of the process.

    Two hubs pointed at the same directory used to share one SQLite file:
    both workers polled and claimed the same item rows, and every progress
    write from the loser landed as "database is locked" (428 of them in one
    log). The OS releases the lock when the holder dies, so a crashed hub
    never blocks the next one — only a live second hub does.

    Returns the open lock handle (the caller must keep a reference for as
    long as the lock should live) or raises SystemExit with the name of the
    live holder when another hub already owns the database.
    """
    lock_path = db_path.with_name(db_path.name + ".lock")
    handle = open(lock_path, "a+")
    try:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write("0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as lock_err:
        holder = ""
        try:
            handle.seek(0)
            holder = handle.read().strip()
        except OSError:
            pass
        handle.close()
        raise SystemExit(
            f"[hub] another hub already owns {db_path}"
            + (f" (pid {holder})" if holder else "")
            + " — quitting instead of sharing the database") from lock_err
    handle.seek(0)
    handle.truncate()
    handle.write(str(os.getpid()))
    handle.flush()
    return handle


def _default_root() -> str:
    """Where finished files go when the config names no root.

    The extension's library target is the folder the operator actually watches,
    and the native host writes it to ``native-host/library-target.txt``. Falling
    back to ``~/Downloads/Ablierated`` while the extension targets another drive
    is how 8 GB landed where nobody looked. A configured root_dir still wins.
    """
    try:
        target = (REPO_ROOT / "native-host" / "library-target.txt").read_text(encoding="utf-8").strip()
    except OSError:
        target = ""
    return target or str(Path.home() / "Downloads" / "Ablierated")


def _walk_ports(start: int = DEFAULT_PORT) -> int:
    """Walk 18789..18795, return the first free port."""
    for port in PORT_FALLBACK_RANGE:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    # Every port in the range is taken: starting anyway would race for a port the
    # walk already know is busy, and uvicorn's own bind failure is the confusing
    # shape of that.
    lo, hi = PORT_FALLBACK_RANGE[0], PORT_FALLBACK_RANGE[-1]
    raise SystemExit(f"[hub] no free port in {lo}-{hi}; stop the other hub or free one")


def _make_icon_image():
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.ellipse([8, 8, 56, 56], fill=(40, 140, 90, 255))
    d.rectangle([28, 14, 36, 44], fill=(255, 255, 255, 255))
    d.polygon([(16, 40), (48, 40), (32, 20)], fill=(255, 255, 255, 255))
    return img


def _start_server(app, port: int, no_tray: bool, icon_state: list):
    """uvicorn in a daemon thread; returns (server_handles, thread) so a quit
    can ask the server to exit instead of killing the process mid-flush."""
    # pythonw detaches the console: sys.stdout/sys.stderr arrive as None, and
    # uvicorn's logging writes to stderr — a None there kills the server thread
    # silently (process alive, port never bound; measured 2026-12-14). Point
    # both at devnull so the thread survives; the tray/headless console paths
    # already have real streams and are untouched.
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")
    servers: list = []

    def run():
        config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        server = uvicorn.Server(config)
        servers.append(server)
        server.run()

    t = threading.Thread(target=run, daemon=True, name="uvicorn")
    t.start()
    return servers, t


def boot_server(config_path: Path, cfg: dict, explicit_port: Optional[int] = None,
               root_dir: Optional[str] = None):
    """Port resolution plus the full server boot: SOCKS from config, db lock,
    stale-row reclaim, orphan sweep, retention prune, legacy re-seal, auth and
    the app itself. Shared by the tray/headless entry and the desktop app so
    boot semantics live in one place. Returns (app, db_lock, port); keep
    db_lock alive for the process's life — it is the single-owner guard on
    hub.db, and a second hub sharing it quits instead of corrupting.
    """
    # RT-BOOTLOG: the capture starts here rather than in main() because both
    # entry points — `python -m hub` and `pythonw -m hub.desktop_app` — come
    # through this function, and every policy line below is printed exactly
    # once per boot. Under pythonw there is no console and the launcher's
    # redirect measured 0 bytes, so this ring is the only copy of them.
    bootlog.attach()

    cfg_socks = socks_from_config(cfg)
    if cfg_socks and not os.environ.get("ABL_HUB_SOCKS_PROXY"):
        os.environ["ABL_HUB_SOCKS_PROXY"] = cfg_socks
        print(f"SOCKS proxy from config: {cfg_socks}")

    # RT-HIDDEN-PULL: config may carry "hidden_pull": true (clearnet bytes ride the
    # exit too) and "direct_fallback": false (refuse the leak instead of taking it).
    # Environment wins over config so a shell can override without editing the file.
    for cfg_key, env_key in (("hidden_pull", "ABL_HUB_HIDDEN_PULL"),
                             ("direct_fallback", "ABL_HUB_DIRECT_FALLBACK")):
        if cfg.get(cfg_key) is not None and not os.environ.get(env_key):
            os.environ[env_key] = "1" if cfg.get(cfg_key) else "0"
            print(f"{env_key} from config: {os.environ[env_key]}")
    # RT-HARDEN: hidden_pull is a promise that clearnet bytes ride the exit. The
    # policy lives in hidden_pull_guard() so it can be tested without booting a
    # server; boot_server only prints what it returns.
    for line in hidden_pull_guard(cfg, os.environ):
        print(line)

    # RT-EGRESS-TEST: prove the configured exit actually answers a hostname
    # through SOCKS before the hub starts serving. A dead daemon (the 9050 shape,
    # or Tor still building its first circuit at logon) used to surface only at
    # the first download, as a SOCKS failure on a real item. One probe here turns
    # that into a boot-time fact. It is a WARNING and not a refusal on purpose: an
    # absent exit under hidden_pull is a config contradiction the operator has to
    # fix, but a daemon that is merely late is transient, and refusing boot would
    # take the console and the queue down with it. RT-PROXYDOWN names the dead hop
    # on every item until it recovers, so nothing is lost by not aborting. Skipped
    # when no exit is configured (hidden_pull off) — there is nothing to test.
    socks_addr = socks_from_config(cfg) or os.environ.get(egress.SOCKS_ENV)
    if socks_addr and egress._flag(os.environ, egress.HIDDEN_ENV):
        print(_egress_selftest(socks_addr))

    # RT-CONFIG-HASH runs after the db is opened (below) — it stores the hash
    # in hub.db's config table, so it needs the HubDB handle.

    # port: explicit flag wins; else recorded port; else walk
    if explicit_port:
        # M-85: an explicit port is not exempt from the probe. The walk was the
        # only path that tested a socket, so --port on a busy port reached
        # uvicorn's bind failure — the confusing shape of a known problem.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            try:
                probe.bind(("127.0.0.1", explicit_port))
            except OSError:
                raise SystemExit(
                    f"[hub] port {explicit_port} is busy; free it or pass another") from None
        port = explicit_port
    elif cfg.get("port") in PORT_FALLBACK_RANGE:
        port = cfg["port"]
    else:
        port = _walk_ports()
    cfg["port"] = port
    cfg["root_dir"] = root_dir or cfg.get("root_dir") or _default_root()

    # persistence
    db_lock = acquire_db_lock(config_path.parent / "hub.db")  # held for the process's life
    db = HubDB(config_path.parent / "hub.db")
    assert db_lock is not None  # the name keeps the OS lock alive until exit
    # RT-CONFIG-HASH: record a hash of the egress-relevant config keys at boot
    # so a flip between restarts is visible. The ACL locks the file, but a
    # local admin/SYSTEM can still edit it; this makes the change findable
    # without diffing by hand. Stored in hub.db's config table.
    _config_hash_check(db, cfg)
    disk = DiskManager(Path(cfg["root_dir"]))
    # RT-004/005: tighten the library root and keys/ now that the root exists.
    # Background daemon thread: the walk runs one icacls per file and takes
    # minutes on a full library — synchronously it blocked boot_server before
    # the port bind, so the tray probed a dead port while the walk ground on.
    # The root's own DACL lands within seconds; children are best-effort.
    threading.Thread(target=_tighten_data_dirs, args=(cfg,),
                     name="acl-tighten", daemon=True).start()
    # RT-006: rows from before the seal carry plaintext JSON; re-seal at boot.
    try:
        resealed = db.reseal_legacy_secrets()
        if resealed["cookies"] or resealed["headers"]:
            print(f"[hub] re-sealed {resealed['cookies']} cookie and "
                  f"{resealed['headers']} header row(s) left plaintext")
        if resealed["skipped"]:
            print(f"[hub] {resealed['skipped']} row(s) stay plaintext: no seal key",
                  file=sys.stderr)
    except Exception as e:
        print(f"hub: legacy cookie re-seal skipped: {e}", file=sys.stderr)
    # A hub process that died mid-job leaves rows stuck in-flight; no worker
    # will ever re-pick them, so fail them at boot before the sweep below.
    reclaimed = db.reclaim_stale_inflight()
    if reclaimed:
        print(f"[hub] reclaimed {len(reclaimed)} item row(s) left mid-download by a stopped hub")
    # RT-RESTART: a stopped hub is not a site failure. The reclaim above (and every
    # previous one) labelled those rows failed/hub-offline/'interrupted: hub
    # stopped'; here the same rows go back to queued, because the thing that broke
    # the transfer is now running again. It has to happen BEFORE the sweep: the
    # sweep keeps a .part for every non-terminal row, so requeueing first is what
    # lets the retry resume from bytesDone instead of Range-ing from 0.
    requeued = db.requeue_hub_stopped()
    if requeued:
        moved = sum(r["bytesDone"] for r in requeued)
        print(f"[hub] requeued {len(requeued)} item row(s) the stopped hub interrupted "
              f"({moved / 1048576:.1f} MB already on disk, resuming not restarting)")
    # Startup sweep: .part files whose final name no item row claims are
    # wreckage from crashed runs. Runs before prune_terminal so failed rows
    # are still visible to the retention decision (keep_failed_parts).
    rows = db.list_items()
    terminal_states = ("complete", "failed", "expired", "cancelled")
    keep = {it["finalName"] for it in rows if it.get("finalName") and it.get("status") not in terminal_states}
    retain = {it["finalName"] for it in rows if it.get("finalName") and it.get("status") in ("failed", "expired")} \
        if cfg.get("keep_failed_parts", False) else set()
    swept = disk.sweep_orphan_parts(keep, retain)
    if swept["deleted"]:
        print(f"[hub] swept {len(swept['deleted'])} orphan .part file(s) from {cfg['root_dir']}")
    # RT-SEGORPHAN: a segment pull's workspace is a DIRECTORY beside its .part,
    # so the sweep above cannot see it, and both of its owners have to remember
    # to rmtree (fetch() on error, plus twelve exits in lane3_widepipe). The
    # table says they do not all remember: measured 2026-12-16, four `expired`
    # rows still owned their `.item-…-segments` directories — 205 MB of segments
    # for minted URLs that are gone, so those bytes are litter, not a resume
    # point. An in-flight item's workspace is never touched.
    swept_seg = disk.sweep_orphan_segment_dirs(
        {it["itemId"] for it in rows if it.get("status") not in terminal_states})
    if swept_seg["removed"]:
        print(f"[hub] swept {len(swept_seg['removed'])} orphan segment dir(s) "
              f"({swept_seg['bytes'] / 1048576:.1f} MB) from {cfg['root_dir']}")
    retention_days = HubDB.retention_days(cfg.get("retention_days"))
    pruned = db.prune_terminal(days=retention_days)
    # Printed at boot because the policy was otherwise invisible until the day it
    # ate the history: this runs ONLY here, so a long-lived hub never prunes.
    if retention_days <= 0:
        print("[hub] retention: item rows kept (retention_days 0); "
              f"ledger trimmed to {pruned.get('ledgerKept', 1000)} events")
    else:
        print(f"[hub] retention: pruned {pruned.get('itemsPruned', 0)} item row(s) "
              f"and {pruned.get('jobsPruned', 0)} job(s) older than {retention_days}d"
              if pruned.get("itemsPruned") else
              f"[hub] retention: nothing older than {retention_days}d to prune")
    telemetry = Telemetry(db)
    auth = AuthManager(cfg["token"], cfg.get("paired_origin"), cfg.get("nonce"),
                       paired_origins=cfg.get("paired_origins"),
                       self_origins=[f"http://127.0.0.1:{cfg['port']}", f"http://localhost:{cfg['port']}"])

    # refresh the one-shot nonce in config (a successful /pair burns it; a
    # failed attempt leaves it valid so one typo is not a lockout — M-151)
    save_config(config_path, cfg)

    def _persist(c):
        save_config(config_path, c)

    app = make_app(
        config=cfg, db=db, disk=disk, telemetry=telemetry, auth=auth,
        on_shutdown=None,
        persist_config=_persist,
    )
    # Expose auth on app.state so main()'s tray path (and desktop_app) can read
    # the nonce without boot_server changing its 3-tuple return signature.
    app.state.auth = auth
    return app, db_lock, port


def main() -> None:
    # RT-CLI: `hub status`, `hub lanes [host...]`, `hub tail [N]`,
    # `hub attempts <itemId>`, `hub next [browser] [N]` and
    # `hub replay <itemId>` are clients
    # of a running hub, not a server start. Intercepted before argparse so the
    # server flags (--root, --no-tray, --socks-proxy) stay exactly as they were
    # and a verb never has to be threaded through the server's parser; a bare
    # `hub` with no verb still boots the server.
    #
    # The guard is "first word is not a flag", not "first word is a known verb":
    # the server parser takes no positionals, so `hub up` otherwise dies with
    # argparse's "unrecognized arguments" — which reads like a broken hub, not
    # like a typo. cli.run() answers with the verb list instead.
    from hub import cli as hub_cli
    if len(sys.argv) > 1 and not str(sys.argv[1]).startswith("-"):
        raise SystemExit(hub_cli.run(sys.argv[1:]))

    parser = argparse.ArgumentParser(description="Ablierated download hub")
    parser.add_argument("--config", type=str, default=None,
                        help="Path to hub config.json (default: hub/config.json)")
    parser.add_argument("--root", type=str, default=None,
                        help="Root download directory (default: ~/Downloads/Ablierated)")
    parser.add_argument("--socks-proxy", type=str, default=None,
                        help="SOCKS5 proxy address (e.g., 127.0.0.1:9050) for Tor routing")
    parser.add_argument("--no-tray", action="store_true",
                        help="Run headless (no tray icon)")
    parser.add_argument("--port", type=int, default=None,
                        help="Port to bind (default: walk 18789-18795 for a free one; "
                             "an explicit port is bind-probed like the walk)")
    parser.add_argument("--version", action="store_true", help="Print version and exit")
    args = parser.parse_args()

    if args.socks_proxy:
        # No local `import os` here: a function-scoped import would shadow the
        # module-level os for the whole of main() and break later readers of it.
        os.environ["ABL_HUB_SOCKS_PROXY"] = args.socks_proxy
        print(f"SOCKS proxy configured: {args.socks_proxy}")

    if args.version:
        print(f"ablierated-hub {__version__}")
        return

    config_path = Path(args.config) if args.config else Path(__file__).parent.parent / "config.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)

    # load/create config (never silently regenerate a token on every start)
    cfg = load_config(config_path, root_dir=args.root)

    app, db_lock, port = boot_server(config_path, cfg,
                                    explicit_port=args.port, root_dir=args.root)
    # boot_server builds AuthManager locally and returns only (app, db_lock,
    # port); the tray path below needs it for the nonce title. It is exposed on
    # app.state.auth so this stays a 3-tuple unpack (desktop_app.py compatible).
    auth = app.state.auth

    if args.no_tray:
        print(f"[hub] starting on 127.0.0.1:{port} (headless) — root: {cfg['root_dir']}")
        bootlog.freeze()      # boot is over; worker prints are volume, not policy
        _start_server(app, port, True, [])
        # keep the process alive
        while True:
            time.sleep(1)
        return

    # tray path — pystray on the main thread
    try:
        import pystray

        image = _make_icon_image()

        state = {"running": True}

        def quit_action(icon, item):
            state["running"] = False
            icon.stop()
            # M-41: os._exit skipped uvicorn's shutdown and every buffered
            # flush. Ask the server to exit, let icon.run() return, and let the
            # interpreter finish normally below.
            for server in servers:
                server.should_exit = True

        def show_nonce(icon, item):
            icon.title = f"Ablierated Hub — nonce: {auth.current_nonce()}"

        menu = pystray.Menu(
            pystray.MenuItem("Show nonce", show_nonce, default=False),
            pystray.MenuItem("Quit", quit_action),
        )

        icon = pystray.Icon(
            "Ablierated Hub",
            image,
            title=f"Ablierated Hub — nonce: {auth.current_nonce()}",
            menu=menu,
        )

        servers, server_thread = _start_server(app, port, False, [])

        print(f"[hub] starting on 127.0.0.1:{port} — root: {cfg['root_dir']}")
        print(f"[hub] nonce: {auth.current_nonce()}")
        bootlog.freeze()
        icon.run()
        server_thread.join(timeout=5)

    except ImportError:
        print("[hub] pystray unavailable — falling back to headless", file=sys.stderr)
        bootlog.freeze()
        _start_server(app, port, True, [])
        while True:
            time.sleep(1)


if __name__ == "__main__":
    main()
