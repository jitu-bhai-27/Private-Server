@echo off
cd /d "%~dp0"
set STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
copy /Y "%~dp0Start-Live-Background.vbs" "%STARTUP%\PrivateServerLiveAgent.vbs" >nul
wscript "%~dp0Start-Live-Background.vbs"
echo Installed 24/7 Auto-Start on Boot & launched silently in background!
pause
