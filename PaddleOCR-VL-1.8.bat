@echo off
chcp 65001 >nul
title PaddleOCR-VL WebUI
rem Launch the local web UI. ASCII-only on purpose: cmd parses .bat files with the
rem console code page, and Chinese characters here would break the parser.
call "%~dp0env.bat"
cd /d "%~dp0webui"
if not exist "%~dp0.venv\Scripts\python.exe" (
  echo.
  type "%~dp0hint.txt"
  pause
  exit /b 1
)
echo.
echo   PaddleOCR-VL WebUI
echo   --------------------------------------------
echo   Browser will open at http://127.0.0.1:7860
echo   Keep this window open. Press Ctrl+C to stop.
echo   --------------------------------------------
echo.
"%~dp0.venv\Scripts\python.exe" "%~dp0webui\app.py"
echo.
echo [stopped] WebUI service has exited.
pause
