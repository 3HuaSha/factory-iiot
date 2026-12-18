@echo off
if exist "%USERPROFILE%\Documents\Codex\VHCMIS-local" echo stop>"%USERPROFILE%\Documents\Codex\VHCMIS-local\monitor-stop.flag"
echo The monitor will stop after the current check.
pause
