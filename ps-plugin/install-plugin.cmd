@echo off
rem Rasgo Canvas PS plugin - one-click installer launcher.
rem Intentionally pure ASCII: under a GBK console, non-ASCII bytes in a batch
rem file are mis-decoded and the run breaks. Do not add Chinese text here.
rem Run the PowerShell script from the same folder, bypassing local policy.
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File install-plugin.ps1
echo.
echo You can close this window now.
pause
