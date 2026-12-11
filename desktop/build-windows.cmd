@echo off
rem ===================================================================
rem  Kuro TV for desktop - build the Windows installer and a single
rem  portable .exe on this PC. Double-click this file.
rem
rem  Needs Node.js 18+ (https://nodejs.org). Nothing else: no Rust, no
rem  Visual Studio, no JDK. The Electron runtime is downloaded once.
rem ===================================================================
setlocal
cd /d "%~dp0"
title Kuro TV - Windows build

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js was not found.
  echo Install the LTS build from https://nodejs.org/ and run this file again.
  echo.
  pause
  exit /b 1
)

echo Node:
call node --version

if not exist node_modules (
  echo.
  echo Installing dependencies ^(first run downloads Electron for Windows, about 120 MB^)...
  call npm install
  if errorlevel 1 goto :failed
)

echo.
echo Extracting the 1.5.8 web bundle from the release archive...
call npm run sync-assets
if errorlevel 1 goto :failed

echo.
echo Building the installer and the portable exe...
call npm run dist:win
if errorlevel 1 goto :failed

echo.
echo ===================================================================
echo  Done. Files written to:
echo    "%~dp0release"
echo.
dir /b "%~dp0release\*.exe" 2>nul
echo.
echo  "Kuro TV Setup 1.5.8.exe"    - installer with Start Menu shortcut
echo  "Kuro TV 1.5.8.exe"          - portable, single file, no install
echo.
echo  Both are unsigned: Windows SmartScreen will warn on first run
echo  ("More info" -^> "Run anyway"), which is expected without a
echo  code-signing certificate.
echo ===================================================================
pause
exit /b 0

:failed
echo.
echo The build failed. The messages above say why.
echo Common causes: no internet (Electron download), or a policy blocking
echo npm. You can still run the app from source with:  npm start
echo.
pause
exit /b 1
