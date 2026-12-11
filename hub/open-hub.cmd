@echo off
setlocal EnableExtensions
rem Ablierated Hub -- double-click launcher (desktop app, not a browser tab).
rem
rem Launches the native window app: hub.desktop_app attaches to a running hub
rem or starts one, waits for it, and shows the console in a native window with
rem a tray icon. pythonw keeps the launch windowed. "nopause" skips the
rem interactive pause (the hidden VBS wrapper passes it) so a hidden launch
rem can never hang. With no windowed python, falls back to opening the console
rem in the browser.

set "HUB_DIR=%~dp0"
cd /d "%HUB_DIR%"

rem Resolve a windowed python: pythonw shows no console.
set "PYW="
for %%p in (
    "C:\Python314\pythonw.exe"
    "C:\Python313\pythonw.exe"
    "%LOCALAPPDATA%\Programs\Python\Python314\pythonw.exe"
    "%LOCALAPPDATA%\Programs\Python\Python313\pythonw.exe"
) do if exist %%p if not defined PYW set "PYW=%%~p"
if not defined PYW (
    for /f "delims=" %%p in ('where pythonw 2^>nul') do if not defined PYW set "PYW=%%p"
)

if defined PYW (
    start "" "%PYW%" -m hub.desktop_app
    exit /b 0
)

rem Fallback: browser, for boxes without a windowed python.
set "PORT="
for /f "tokens=2 delims=:, " %%a in ('findstr /c:"\"port\"" "%HUB_DIR%config.json" 2^>nul') do (
    for %%b in ("%%a") do set "PORT=%%~b"
)
if not defined PORT set "PORT=18790"
start "" "http://127.0.0.1:%PORT%/"
if /i not "%~1"=="nopause" (
    echo No pythonw.exe found -- opened the browser instead of the desktop app.
    echo Install Python 3 for the native window.
    pause
)
exit /b 0
