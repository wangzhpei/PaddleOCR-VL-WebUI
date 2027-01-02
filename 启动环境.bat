@echo off
chcp 65001 >nul
rem Open a command prompt with the environment activated (advanced / CLI mode).
rem ASCII-only on purpose - see the note in PaddleOCR-VL-1.8.bat.
call "%~dp0env.bat"
cd /d "%ROOT%"
if not exist "%ROOT%.venv\Scripts\python.exe" (
  echo.
  type "%~dp0hint.txt"
  echo.
  cmd /k
  exit /b
)
echo PaddleOCR-VL-1.8 environment ready (diagnostics only - normal use is 一键启动.bat).
echo   python install_check.py            check the install
echo   python install_check.py --preload  check the install and OCR one sample
cmd /k
