@echo off
rem PaddleOCR-VL WebUI updater launcher
rem   update.bat              check and update
rem   update.bat -CheckOnly   only check for a newer version
rem   update.bat -DryRun      download and list which files would change
rem   update.bat -Force       reinstall even if version is the same
chcp 65001 >nul
setlocal
title PaddleOCR-VL WebUI - Update

set "DIR=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%DIR%update.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
  echo Done.
) else (
  echo Exited with code %RC%.
)
echo.
pause
endlocal
exit /b %RC%
