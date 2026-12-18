@echo off
rem Double-click to flash the compiled tb1 firmware over USB (no compiling). Optional: flash_usb.cmd COM61
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0flash_usb.ps1" %*
pause
