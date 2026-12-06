@echo off
rem FishDeck launcher: start the local server, then open it in the default browser.
cd /d "%~dp0"
if not exist "data" mkdir "data"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node 20 or newer from https://nodejs.org/
  pause
  exit /b 1
)
start "" /min node server.mjs
timeout /t 2 >nul
start "" http://127.0.0.1:7788
