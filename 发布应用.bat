@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0deploy\windows\deployment-log.ps1" publish %*
set "publish_exit=%errorlevel%"
if not "%publish_exit%"=="0" (
  echo 发布操作未完成，请查看上方具体错误。
  pause
)
endlocal & exit /b %publish_exit%
