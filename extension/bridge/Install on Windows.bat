@echo off
rem Double-click this file to set up the Claude bridge for Discord Archivist.
cd /d "%~dp0"
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this computer.
  echo Install it from https://nodejs.org, then run this file again.
) else (
  node install.mjs
)
echo.
pause
