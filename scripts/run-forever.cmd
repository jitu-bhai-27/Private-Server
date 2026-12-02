@echo off
setlocal
cd /d "%~dp0.."

if not exist "data" mkdir "data"

:RESTART_LOOP
set "NODE_EXE=node"
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"

echo [%date% %time%] Starting Private Server... >> "data\server.log"
"%NODE_EXE%" "server\server.js" >> "data\server.log" 2>&1

:: Rotate log if it grows above 5 MB
for %%F in ("data\server.log") do (
    if exist "data\server.log" if %%~zF GTR 5242880 (
        move /Y "data\server.log" "data\server.log.old" >nul 2>&1
    )
)

echo [%date% %time%] Server exited with code %ERRORLEVEL%, restarting in 3s... >> "data\server.log"
timeout /t 3 /nobreak >nul
goto RESTART_LOOP
