@echo off
setlocal
set SHARED=C:\AI-Local\ablierated-media-downloader
set SHARENAME=ablierated
if not exist "%SHARED%" ( echo shared copy missing & pause & exit /b 1 )

rem dedicated share, so neither machine depends on the whole C: share
rem M-55: READ, not FULL. The consumer of this share is the other machine on
rem the LAN picking up the single copy; nothing in the tree writes through it.
rem An operator whose consumer really writes changes this one line on purpose.
rem M-55 (principal): Authenticated Users, not Everyone. The consumer holds an
rem account on the sharing machine and signs on to the share; an anonymous
rem guest gets nothing. If the consumer really is anonymous (guest logon, no
rem account), this is the one line to widen, on purpose: /GRANT:Everyone,READ.
net share %SHARENAME%="%SHARED%" /GRANT:"*S-1-5-11",READ >nul 2>&1
if errorlevel 1 echo NOTE: could not create the share - run this as administrator.

if exist P:\ablierated-media-downloader\ (
  rem M-55: a junction is a pointer — removing it deletes nothing. A real
  rem directory is the operator's previous copy: park it under a timestamp,
  rem never rd /s /q it.
  dir /AL P:\ablierated-media-downloader >nul 2>&1
  if not errorlevel 1 (
    rmdir P:\ablierated-media-downloader
  ) else (
    move P:\ablierated-media-downloader P:\ablierated-media-downloader.pre-shared-%RANDOM% || ( echo move failed & pause & exit /b 1 )
  )
)
mklink /J P:\ablierated-media-downloader "%SHARED%" || ( echo junction failed & pause & exit /b 1 )

echo.
echo P: now points at the single copy; \%COMPUTERNAME%\%SHARENAME% exposes it.
echo Reload the extension on chrome://extensions.
pause
