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

import os
import subprocess
import sys
import time
import webbrowser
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
from . import bootlog

ICON_PATH = REPO_ROOT / "icons" / "icon128.png"

# A tab minted on about:blank is not a page yet: console.js opens the window
# first (Chrome's user activation is one-shot and an `await fetch` spends it)
# and sets the URL once the hub answers. Opening these in the browser would
# put an empty tab in front of the operator.
POPUP_BLANK_URLS = ("", "about:blank")

# Popups are invisible pages, so nothing ever frees them; the cap keeps a
# long-lived window from accumulating them forever.
POPUP_PAGES_KEPT = 24


def popup_should_open(url: str) -> bool:
    """Is this popup navigation a real page worth handing to the browser?"""
    if not url:
        return False
    # Tolerant of the about:blank/ form some engines normalise to.
    return url.strip().lower().rstrip("/") not in POPUP_BLANK_URLS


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
        from PySide6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile
        from PySide6.QtWebEngineWidgets import QWebEngineView
    except ImportError as error:
        # No Qt on this box: degrade to the browser the way the .cmd used to,
        # and say why instead of dying silently under pythonw.
        print(f"[hub] desktop window unavailable ({error}); opening the browser",
              file=sys.stderr)
        bootlog.freeze()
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

    class _ConsolePage(QWebEnginePage):
        """The console's page, and the host for its popups.

        A bare QWebEngineView has no createWindow, so window.open has nowhere
        to go: the console prints "popup blocked" and the operator's browser
        never sees the page. The operator asked for popups to open IN THE
        BROWSER, so each popup page reports the URL it is finally taken to
        and we hand that to the system browser once — about:blank stubs are
        skipped, because console.js opens the window before it knows the URL
        and only then points it at the real page.
        """

        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._opened: list = []
            self._seen_urls: set = set()
            self.loadFinished.connect(self._open_in_browser)

        def createWindow(self, window_type):
            popup = _ConsolePage(self.profile(), self)
            self._opened.append(popup)
            # Popups are invisible pages with no window of their own, so
            # nothing frees them; drop the oldest past the cap.
            while len(self._opened) > POPUP_PAGES_KEPT:
                oldest = self._opened.pop(0)
                oldest.deleteLater()
            return popup

        def _open_in_browser(self, ok):
            target = self.url().toString()
            if self is view_page or not popup_should_open(target):
                return
            if target in self._seen_urls:
                return
            self._seen_urls.add(target)
            try:
                webbrowser.open(target)
            except Exception as error:  # a missing browser must not kill the hub
                print(f"[hub] could not open {target} in the browser: {error}",
                      file=sys.stderr)

    view = _HubWindow()
    # QWebEngineView has no profile() (that is a page method); build the page
    # on the default profile first, then hand it to the view, and every popup
    # created later inherits it through createWindow's self.profile().
    view_page = _ConsolePage(QWebEngineProfile.defaultProfile(), view)
    view.setPage(view_page)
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
    action_grants = menu.addAction("Host grants…")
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

    # The confinement grants have to live somewhere an operator can reach them:
    # user-level environment variables, edited here instead of by hand. The
    # host reads them once at start, so the dialog says so out loud.
    def read_user_grant(name: str) -> str:
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment') as key:
                value, _ = winreg.QueryValueEx(key, name)
            return str(value or '')
        except Exception:
            return os.environ.get(name, '')

    def write_user_grant(name: str, value: str) -> None:
        no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if value:
            subprocess.run(['setx', name, value], capture_output=True,
                           creationflags=no_window)
        else:
            subprocess.run(['reg', 'delete', r'HKCU\Environment', '/v', name, '/f'],
                           capture_output=True, creationflags=no_window)

    def show_host_grants():
        from PySide6.QtWidgets import (
            QDialog, QFileDialog, QLabel, QPushButton, QVBoxLayout,
        )
        extra_name = 'ABLIERATED_HOST_EXTRA_ROOTS'
        blunt_name = 'ABLIERATED_HOST_ALLOW_OUTSIDE'
        dlg = QDialog(view.window() or view)
        dlg.setWindowTitle('Host grants')
        layout = QVBoxLayout(dlg)
        info = QLabel()
        layout.addWidget(info)

        def refresh():
            extra = read_user_grant(extra_name)
            blunt = read_user_grant(blunt_name)
            info.setText(
                'The native host reads its grants once, at start. After a change '
                'here, restart the host (hub tray Quit, or relaunch the browser).'
                '\n\n'
                f'{extra_name}: {extra or "(unset)"}\n'
                f'{blunt_name}: {"1 (any absolute path)" if blunt else "(unset)"}')

        def add_root():
            folder = QFileDialog.getExistingDirectory(dlg, 'Folder to add as a host root')
            if not folder:
                return
            parts = [p for p in read_user_grant(extra_name).split(';') if p.strip()]
            if folder not in parts:
                parts.append(folder)
                write_user_grant(extra_name, ';'.join(parts))
            refresh()

        def toggle_blunt():
            current = read_user_grant(blunt_name)
            write_user_grant(blunt_name, '' if current else '1')
            refresh()

        add_btn = QPushButton('Add folder as extra root…')
        add_btn.clicked.connect(add_root)
        blunt_btn = QPushButton('Toggle blunt allow-outside grant')
        blunt_btn.clicked.connect(toggle_blunt)
        layout.addWidget(add_btn)
        layout.addWidget(blunt_btn)
        refresh()
        dlg.exec()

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
    action_grants.triggered.connect(show_host_grants)
    action_nonce.triggered.connect(show_nonce)
    action_quit.triggered.connect(quit_app)
    tray.activated.connect(
        lambda reason: show_window() if reason in
        (QSystemTrayIcon.Trigger, QSystemTrayIcon.DoubleClick) else None)

    # RT-BOOTLOG: last line of the boot path. Freezing here is what keeps the
    # ring a boot log — the Qt web engine and the workers print on afterwards,
    # and an unfrozen ring would scroll the retention line out of it within a
    # few downloads.
    bootlog.freeze()
    return qt.exec()


if __name__ == "__main__":
    sys.exit(main())