@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0daily-status.ps1"
pause
