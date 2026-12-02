@echo off
title Private Server - Windows Live Sync Agent
cd /d "%~dp0"

echo ======================================================================
echo           Private Server - Windows PC / Laptop Sync Agent
echo ======================================================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not found on this computer.
    echo Please install Node.js from https://nodejs.org/ to run the sync agent.
    pause
    exit /b
)

if not exist SyncFolder (
    echo Creating local SyncFolder directory...
    mkdir SyncFolder
)

echo Starting Live Continuous File Synchronizer...
echo Files placed inside "%~dp0SyncFolder" will sync live to Private Server.
echo.
node sync-agent.js
pause
