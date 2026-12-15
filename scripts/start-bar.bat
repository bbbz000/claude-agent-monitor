@echo off
rem One-click launcher for the taskbar bar (auto npm install on first run).
rem NOTE: keep this file ASCII-only. cmd.exe parses .bat as the ANSI codepage,
rem so non-ASCII comments corrupt parsing on Chinese Windows (GBK).
rem The script lives in scripts/; switch working directory to the repo root
rem (the parent of %~dp0).
cd /d "%~dp0.."

rem --nopause: passed by start-bar-hidden.vbs (hidden window); on error do not
rem pause (pause would hang forever inside a hidden window).
set "NOPAUSE="
if /i "%~1"=="--nopause" set "NOPAUSE=1"

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js first.
    if not defined NOPAUSE pause
    exit /b 1
)

if not exist "node_modules\electron" (
    echo [INFO] Installing electron for the first time, please wait...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed.
        if not defined NOPAUSE pause
        exit /b 1
    )
)

rem If launched from a terminal spawned by an Electron host (e.g. DeepSeek
rem Harness), the environment carries ELECTRON_RUN_AS_NODE=1, which makes
rem electron.exe run as plain Node - no bar and no tray icon. Clear it before
rem launching (it is only used between Electron's own internal processes).
echo [INFO] ELECTRON_RUN_AS_NODE before clear = [%ELECTRON_RUN_AS_NODE%]
set "ELECTRON_RUN_AS_NODE="

echo [INFO] Starting taskbar bar...
echo [INFO] node version:
node --version
rem Hidden launch (.vbs): use start /b so electron detaches from this batch,
rem letting the .bat return immediately instead of waiting for electron's
rem whole lifetime.
rem Direct double-click (no --nopause): keep call, so the console stays in
rem the foreground for logs.
if defined NOPAUSE (
    start "" /b cmd /c npm run bar
    exit /b 0
)
call npm run bar
echo [INFO] electron exited, errorlevel=%ERRORLEVEL%
rem Keep the window open when electron exits (crash or quit): the error/log lines
rem above stay readable instead of flashing away.
pause
