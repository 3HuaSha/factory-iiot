@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0metabase.ps1" status
if errorlevel 1 echo Please review the message above.
pause
