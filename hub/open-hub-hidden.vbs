rem Ablierated Hub -- hidden launcher for the desktop shortcut.
rem Runs open-hub.cmd with no console window; "nopause" keeps a hidden
rem launch from ever hanging on an interactive pause.
Dim shell, here, cmd
Set shell = CreateObject("WScript.Shell")
here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
cmd = """" & here & "open-hub.cmd"" nopause"
shell.Run cmd, 0, False
