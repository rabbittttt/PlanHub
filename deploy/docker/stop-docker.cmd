@echo off
setlocal EnableExtensions
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0deployment-log.ps1" stop-docker %*
set "result=%errorlevel%"
if not "%result%"=="0" (pause)
endlocal & exit /b %result%
