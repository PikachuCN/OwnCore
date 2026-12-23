@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "PS_SCRIPT=%SCRIPT_DIR%dev-c25-walkthrough.ps1"
if not exist "%PS_SCRIPT%" set "PS_SCRIPT=%SCRIPT_DIR%scripts\dev-c25-walkthrough.ps1"
if not exist "%PS_SCRIPT%" (
  echo [FAIL] dev-c25-walkthrough.ps1 not found under %SCRIPT_DIR%
  exit /b 2
)
chcp 65001 >nul 2>&1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" %*
set "EXIT_CODE=%ERRORLEVEL%"
if "%~1"=="" if not defined OWNCORE_NO_PAUSE if not defined CI (
  echo.
  echo Exit code: %EXIT_CODE%
  pause
)
exit /b %EXIT_CODE%