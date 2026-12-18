@echo off
title AI Trade Connect - Local Cockpit
cd /d "%~dp0artifacts\api-server"
echo ============================================
echo   AI Trade Connect - Local Cockpit
echo ============================================
if not exist dist\cockpit.mjs (
  echo First run - building the engine bundle...
  call pnpm run engine:build
)
echo.
echo Starting cockpit... your browser will open in a moment.
echo Keep this window open while you use the cockpit.
echo Close this window to stop the engine.
echo.
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:8787'"
node --env-file=..\..\.env dist\cockpit.mjs
echo.
echo Cockpit stopped. Press any key to close.
pause >nul
