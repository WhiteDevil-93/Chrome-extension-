"""Ablierated Hub — desktop app: a native window, not a browser tab.

The hub server runs in this process when no hub is listening yet (the same
boot path as `python -m hub`, shared through boot_server); when one already
is, the window attaches to it and quitting leaves the running hub alone. A
system-tray icon carries the pairing nonce and the Quit action: closing the
window hides it, and the tray keeps the app — and, when it owns the server,
the hub — alive.

Entry: `python -m hub.desktop_app` (or pythonw for no console). Under
pythonw an ImportError on Qt degrades to opening the browser and says why,
rather than dying silently.
"""

from __future__ import annotations

import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Optional

from .__main__ import (
    HUB_TOKEN_ACCOUNT,
    HUB_TOKEN_SERVICE,
    PORT_FALLBACK_RANGE,
    REPO_ROOT,
    _start_server,
    _walk_ports,
    boot_server,
    load_config,
)

ICON_PATH = REPO_ROOT / "icons" / "icon128.png"


def read_hub_token(cfg: dict) -> str:
    """The hub token from the credential store, falling back to config.json.

    The same source the hub reads at boot, so the app never guesses at a
    second credential. Empty when neither holds one."""
    try:
        import keyring
        token = keyring.get_password(HUB_TOKEN_SERVICE, HUB_TOKEN_ACCOUNT) or ""
    except Exception:
        token = ""
    return token or str(cfg.get("token") or "")


def build_console_url(port: int, token: str) -> str:
    """The console URL for the app's own window.

    The console accepts the token in the page URL once and then keeps it in
    localStorage, so the app's window opens already authenticated: the token
    gate exists for browser pages and other sessions — a drive-by fetch to
    loopback still has no credential — and the app is the operator's own
    process on their own machine, where pasting it back would be friction
    with nothing to show for it."""
    url = f"http://127.0.0.1:{port}/"
    if token:
        from urllib.parse import quote_plus
        url = f"{url}?token={quote_plus(token)}"
    return url


def probe_port(port: int, timeout: float = 2.0) -> Optional[int]:
    """Any HTTP answer means a hub is listening: /health is token-gated, / is
    not, and a 401 still proves the process is up. None when nothing answers."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=timeout) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code
    except Exception:
        return None


def main(argv: Optional[list] = None) -> int:
    config_path = Path(__file__).resolve().parent.parent / "config.json"
    cfg = load_config(config_path)
    port = cfg.get("port") if cfg.get("port") in PORT_FALLBACK_RANGE else _walk_ports()

    attached = probe_port(port) is not None
    servers = None
    db_lock = None
    if not attached:
        app, db_lock, port = boot_server(config_path, cfg)
        servers, _thread = _start_server(app, port, True, [])
        deadline = time.time() + 30
        while time.time() < deadline and probe_port(port) is None:
            time.sleep(0.25)

    url = build_console_url(port, read_hub_token(cfg))

    try:
        from PySide6.QtGui import QIcon
        from PySide6.QtWidgets import (
            QApplication, QMenu, QMessageBox, QSystemTrayIcon,
        )
        from PySide6.QtWebEngineWidgets import QWebEngineView
    except ImportError as error:
        # No Qt on this box: degrade to the browser the way the .cmd used to,
        # and say why instead of dying silently under pythonw.
        import webbrowser
        print(f"[hub] desktop window unavailable ({error}); opening the browser",
              file=sys.stderr)
        webbrowser.open(url)
        return 0

    qt = QApplication(sys.argv[:1] + list(argv or []))
    qt.setApplicationName("Ablierated Hub")
    # Closing the window hides it; the tray keeps the app alive. Quit is the
    # tray's job, so the last window closing must not end the process.
    qt.setQuitOnLastWindowClosed(False)

    icon = QIcon(str(ICON_PATH)) if ICON_PATH.exists() else QIcon()

    class _HubWindow(QWebEngineView):
        def closeEvent(self, event):
            event.ignore()
            self.hide()

    view = _HubWindow()
    view.setWindowIcon(icon)
    view.setWindowTitle("Ablierated Hub")
    view.resize(1280, 860)
    view.setUrl(url)
    view.show()

    tray = QSystemTrayIcon(icon)
    tray.setToolTip("Ablierated Hub" + (" (attached to a running hub)" if attached else ""))
    menu = QMenu()
    action_open = menu.addAction("Open console")
    action_token = menu.addAction("Copy token")
    action_nonce = menu.addAction("Show nonce")
    menu.addSeparator()
    action_quit = menu.addAction("Quit")
    tray.setContextMenu(menu)
    tray.show()

    def show_window():
        view.show()
        view.raise_()
        view.activateWindow()

    def show_nonce():
        QMessageBox.information(
            None, "Ablierated Hub",
            "Pairing nonce (single use):\n\n" + str(cfg.get("nonce") or ""))

    def copy_token():
        # The console's token bar and any raw-API caller need the same token
        # the hub reads from the credential store; this is the one place a
        # person can get it from for the browser surface.
        token = read_hub_token(cfg)
        if token:
            QApplication.clipboard().setText(token)
            QMessageBox.information(None, "Ablierated Hub",
                                    "Hub token copied to the clipboard.")
        else:
            QMessageBox.information(
                None, "Ablierated Hub",
                "No token found — check the credential store "
                f"({HUB_TOKEN_SERVICE}/{HUB_TOKEN_ACCOUNT}).")

    def stop_server():
        if servers:
            for server in servers:
                server.should_exit = True

    def quit_app():
        stop_server()
        tray.hide()
        qt.quit()

    qt.aboutToQuit.connect(stop_server)
    action_open.triggered.connect(show_window)
    action_token.triggered.connect(copy_token)
    action_nonce.triggered.connect(show_nonce)
    action_quit.triggered.connect(quit_app)
    tray.activated.connect(
        lambda reason: show_window() if reason in
        (QSystemTrayIcon.Trigger, QSystemTrayIcon.DoubleClick) else None)

    return qt.exec()


if __name__ == "__main__":
    sys.exit(main())