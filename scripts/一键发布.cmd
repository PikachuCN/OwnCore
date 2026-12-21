@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
chcp 65001 >nul 2>&1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%owncore-release.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if "%~1"=="" if not defined OWNCORE_NO_PAUSE if not defined CI (
  echo.
  echo Exit code: %EXIT_CODE%
  pause
)
exit /b %EXIT_CODE%
