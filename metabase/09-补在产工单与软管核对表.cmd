@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0local.ps1" sync -Reports jobs,tubecheck -From 2026-12-01 -To 2026-12-08
if errorlevel 1 echo Please review the message above.
pause
