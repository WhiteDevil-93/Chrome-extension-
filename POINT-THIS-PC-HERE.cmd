@echo off
setlocal
set SHARED=C:\AI-Local\ablierated-media-downloader
set SHARENAME=ablierated
if not exist "%SHARED%" ( echo shared copy missing & pause & exit /b 1 )

rem dedicated share, so neither machine depends on the whole C: share
net share %SHARENAME%="%SHARED%" /GRANT:Everyone,FULL >nul 2>&1
if errorlevel 1 echo NOTE: could not create the share - run this as administrator.

if exist P:\ablierated-media-downloader\ (
  if exist P:\ablierated-media-downloader.pre-shared rd /s /q P:\ablierated-media-downloader.pre-shared
  move P:\ablierated-media-downloader P:\ablierated-media-downloader.pre-shared || ( echo move failed & pause & exit /b 1 )
)
mklink /J P:\ablierated-media-downloader "%SHARED%" || ( echo junction failed & pause & exit /b 1 )

echo.
echo P: now points at the single copy; \%COMPUTERNAME%\%SHARENAME% exposes it.
echo Reload the extension on chrome://extensions.
pause
