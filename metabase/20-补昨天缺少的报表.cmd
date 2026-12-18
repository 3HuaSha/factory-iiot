@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0daily.ps1"
pause
