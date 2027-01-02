@echo off
rem ============================================================================
rem  PaddleOCR-VL WebUI - single entry point for end users
rem
rem  Double-click this file. Nothing else is needed:
rem    * first run  : builds .venv from the bundled Python, installs packages
rem                   (10-40 minutes, downloads a few GB), then opens the WebUI
rem    * later runs : starts the WebUI straight away
rem
rem  Everything stays inside this folder. Delete the folder to uninstall.
rem ============================================================================
setlocal EnableExtensions
cd /d "%~dp0"
title PaddleOCR-VL WebUI

if exist "%~dp0.venv\Scripts\python.exe" goto run

echo ============================================================================
echo  First run on this computer.
echo.
echo  The runtime environment will be installed automatically:
echo    - private Python 3.11 is already in this folder, nothing to install
echo    - packages from the internet, a few GB, 10-40 minutes
echo    - the OCR model weights, about 2 GB, only once
echo.
echo  You do not need to type anything. Keep this window open.
echo ============================================================================
echo.
call "%~dp0install.bat"
if not exist "%~dp0.venv\Scripts\python.exe" (
  echo.
  echo  [ERROR] the environment is still incomplete. Scroll up for the reason.
  echo          Re-running this file is safe: finished steps are skipped.
  pause
  exit /b 1
)

:run
call "%~dp0PaddleOCR-VL-1.8.bat"
endlocal
