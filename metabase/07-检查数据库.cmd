@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0local.ps1" check
if errorlevel 1 echo Please review the message above.
pause
