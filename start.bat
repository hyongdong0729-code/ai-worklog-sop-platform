@echo off
chcp 65001 >nul
echo Starting AI WorkLog-to-SOP Platform (http://localhost:8787)...
start "" "http://localhost:8787"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1" -Port 8787
pause
