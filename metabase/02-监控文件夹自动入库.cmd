@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0watch.ps1"
if errorlevel 1 echo Please review the message above.
pause
