@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0grouper.ps1" %*
exit /b %ERRORLEVEL%
