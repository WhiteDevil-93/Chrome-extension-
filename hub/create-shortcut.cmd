@echo off
setlocal
rem Creates (or refreshes) the "Ablierated Hub" desktop shortcut.
rem Target: the hidden VBS wrapper, so a double-click shows no console.
rem Icon: the hub icon. Working dir: the hub folder. Idempotent -- re-running
rem just refreshes the shortcut.

set "HUB_DIR=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%PS%" -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ws = New-Object -ComObject WScript.Shell;" ^
  "$desktop = [Environment]::GetFolderPath('Desktop');" ^
  "$lnk = $desktop + '\Ablierated Hub.lnk';" ^
  "$s = $ws.CreateShortcut($lnk);" ^
  "$s.TargetPath = 'wscript.exe';" ^
  "$s.Arguments = '\"%HUB_DIR%open-hub-hidden.vbs\"';" ^
  "$s.WorkingDirectory = '%HUB_DIR%';" ^
  "$s.IconLocation = '%HUB_DIR%ablierated-hub.ico, 0';" ^
  "$s.Description = 'Open the Ablierated download hub console';" ^
  "$s.Save();" ^
  "Write-Host ('shortcut created: ' + $lnk)"
endlocal
