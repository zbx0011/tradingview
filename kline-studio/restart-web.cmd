@echo off
setlocal
cd /d "%~dp0"
echo Stopping any old server on port 4173 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetTCPConnection -LocalPort 4173 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"
timeout /t 2 /nobreak >nul
echo Starting THIS folder: %cd%
call "%~dp0start-local.cmd"
