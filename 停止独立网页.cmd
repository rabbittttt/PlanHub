@echo off
setlocal
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-standalone.ps1" -ReportEmpty %*
set "standalone_exit=%errorlevel%"
if "%standalone_exit%"=="0" exit /b 0
pause
if "%standalone_exit%"=="3" exit /b 0
exit /b %standalone_exit%
