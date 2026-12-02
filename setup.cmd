@echo off
setlocal
cd /d "%~dp0"

set "EXTRA_ARG="
if /I "%~1"=="--reconfigure" set "EXTRA_ARG=-Reconfigure"

net session >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo Requesting Administrator permission for 24/7 server setup...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\" %*\"' -Verb RunAs"
    exit /b 0
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup-server.ps1" -RootDir "%~dp0." %EXTRA_ARG%
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if %EXIT_CODE% NEQ 0 (
    echo [ERROR] Setup encountered an issue (exit code %EXIT_CODE%).
)
pause
exit /b %EXIT_CODE%
