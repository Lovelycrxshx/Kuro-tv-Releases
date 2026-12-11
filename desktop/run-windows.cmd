@echo off
rem Runs Kuro TV for desktop straight from this folder - no build step.
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install the LTS build from https://nodejs.org/ first.
  pause
  exit /b 1
)
if not exist node_modules call npm install
call npm start
if errorlevel 1 pause
