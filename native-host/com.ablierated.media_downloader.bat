@echo off
setlocal
rem Try nvm4w node first, fall back to PATH.
rem Do NOT redirect stderr to a file here. The browser connects the host's stdout and
rem stderr to the same pipe, and a file redirect makes the batch wrapper conflict with that
rem pipe, which kills the host immediately. The host writes its own diagnostics instead.
if exist "C:\nvm4w\nodejs\node.exe" (
    "C:\nvm4w\nodejs\node.exe" "%~dp0host.js"
) else (
    node "%~dp0host.js"
)
endlocal
