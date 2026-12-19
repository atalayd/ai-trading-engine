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
echo.
echo Starting AI Trading Engine. Your browser will open in a moment.
echo Keep this window open while you use the dashboard.
echo Close this window to stop the engine.
echo.
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:8787'"
node --env-file-if-exists=..\..\.env dist\cockpit.mjs
echo.
echo AI Trading Engine stopped. Press any key to close.
pause >nul
