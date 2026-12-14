"""Hub entry — tray + server + login item.

Design doc: hub-design.md §H6 + §7b.
Tray: pystray — tooltip carries the current nonce, icon shows hub state,
menu has a quit button. Runs on the main thread (blocking); uvicorn runs in
a daemon thread.
"""

from __future__ import annotations

import argparse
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

from . import __version__, bootlog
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
            cfg = json.loads(path.read_text(encoding="utf-8"))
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
    if os.environ.get("ABL_HUB_HIDDEN_PULL", "").strip().lower() in ("1", "true", "yes", "on") \
            and not socks_from_config(cfg) and not os.environ.get("ABL_HUB_SOCKS_PROXY"):
        print("WARNING: hidden_pull is on but no socks_proxy is configured — every "
              "clearnet fetch still leaves through the home line. Set \"socks_proxy\".")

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
