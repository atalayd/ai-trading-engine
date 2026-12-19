@echo off
title AI Trading Engine
cd /d "%~dp0artifacts\api-server"
echo ============================================
echo   AI Trading Engine
echo ============================================
if not exist dist\cockpit.mjs (
  echo First run: building the engine bundle.
  call pnpm run engine:build
)
rem Same order the engine uses: COCKPIT_PORT from this window, then from .env, then 8787.
set "COCKPIT_OPEN_PORT=%COCKPIT_PORT%"
if not defined COCKPIT_OPEN_PORT if exist ..\..\.env for /f "usebackq eol=# tokens=1,* delims==" %%a in ("..\..\.env") do if /i "%%a"=="COCKPIT_PORT" set "COCKPIT_OPEN_PORT=%%~b"
if not defined COCKPIT_OPEN_PORT set "COCKPIT_OPEN_PORT=8787"
echo.
echo Starting AI Trading Engine. Your browser will open in a moment.
echo Keep this window open while you use the dashboard.
echo Close this window to stop the engine.
echo.
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:%COCKPIT_OPEN_PORT%'"
node --env-file-if-exists=..\..\.env dist\cockpit.mjs
echo.
echo AI Trading Engine stopped. Press any key to close.
pause >nul
