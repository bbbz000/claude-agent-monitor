@echo off
rem One-click launcher for the terminal panel. ASCII-only file (cmd.exe parses
rem .bat as the ANSI codepage). The script lives in scripts/; switch working
rem directory to the repo root.
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js first.
    pause
    exit /b 1
)

chcp 65001 >nul
title Agent Monitor
node monitor.js
pause
