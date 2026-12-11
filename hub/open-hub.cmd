@echo off
setlocal EnableExtensions
rem Ablierated Hub -- double-click launcher.
rem
rem Opens the hub console: starts the hub if it is not already healthy,
rem then opens the browser at the console URL. The tray icon (when pystray
rem is installed) carries the nonce and a Quit item; this script never
rem blocks on it. Run with "nopause" to skip the interactive pause (the
rem hidden VBS wrapper does) so a hidden launch can never hang.

set "HUB_DIR=%~dp0"
cd /d "%HUB_DIR%"

set "PORT="
for /f "tokens=2 delims=:, " %%a in ('findstr /c:"\"port\"" "%HUB_DIR%config.json" 2^>nul') do (
    for %%b in ("%%a") do set "PORT=%%~b"
)
if not defined PORT set "PORT=18790"
set "URL=http://127.0.0.1:%PORT%/"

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

rem Already listening? Just open the console. The probe is "any HTTP answer"
rem rather than /health: the hub gates /health behind the token, while / serves
rem the console UI to anyone on loopback -- and a 401 still proves the hub is up.
curl.exe -s -m 2 -o nul -w "%%{http_code}" "%URL%" 2>nul | findstr /r "^[1-5][0-9][0-9]" >nul
if not errorlevel 1 (
    start "" "%URL%"
    exit /b 0
)

if not defined PYW (
    echo No pythonw.exe found -- install Python 3, or run the hub manually:
    echo   python -m hub
    if /i not "%~1"=="nopause" pause
    exit /b 1
)

rem Cold start: windowed, cwd = hub dir so `python -m hub` resolves.
start "" "%PYW%" -m hub

rem Wait for health, then open. 30 seconds is generous for a cold start;
rem if it never answers, open anyway and say so.
set "READY="
for /l %%i in (1,1,30) do (
    timeout /t 1 /nobreak >nul
    curl.exe -s -m 2 -o nul -w "%%{http_code}" "%URL%" 2>nul | findstr /r "^[1-5][0-9][0-9]" >nul
    if not errorlevel 1 set "READY=1"
)
if not defined READY (
    echo The hub did not answer on %URL% within 30 seconds.
    echo Opening the console anyway -- check the tray icon or run: python -m hub
    if /i not "%~1"=="nopause" pause
)
start "" "%URL%"
exit /b 0
