@echo off
rem Chrome spawns this launcher with its own environment, and that PATH does not
rem carry node. With a thin PATH the bare fallback exits 9009 with node-not-
rem recognized and the host never starts, which the UI reports as Native host
rem unavailable. So node is resolved by absolute path, never by PATH.
rem Do NOT redirect the host stdout/stderr to a file here: the browser connects
rem both streams to the message pipe and a file redirect kills the host at once.
set "NODE_EXE=%ABLIERATED_NODE_PATH%"
if not exist "%NODE_EXE%" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=C:\nvm4w\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
rem M-24 confinement roots. The host warns once and runs unrestricted while
rem this is unset (host-stderr.log: roots-unconfigured). The library root in
rem both forms — mapped drive and UNC — so realpath matches whichever form the
rem write target resolves to. Override by defining ABLIERATED_HOST_ROOTS in the
rem environment, or extend this list with ';' separators.
if not defined ABLIERATED_HOST_ROOTS set "ABLIERATED_HOST_ROOTS=A:\Downloads\Ablierated;\\10.254.46.1\A\Downloads\Ablierated"
if exist "%NODE_EXE%" goto :run
rem Nothing found. stdout is the browser message pipe, so the reason goes to a
rem file the human at this end of the share can read.
> "%~dp0host-launcher.log" echo node not found: tried ABLIERATED_NODE_PATH, C:\Program Files\nodejs, C:\nvm4w\nodejs, %LOCALAPPDATA%\Programs\nodejs, %ProgramFiles(x86)%\nodejs
exit /b 2
:run
"%NODE_EXE%" "%~dp0host.js"
