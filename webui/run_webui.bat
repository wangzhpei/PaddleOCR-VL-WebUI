@echo off
setlocal
rem Portable launcher: no absolute paths, works from any drive or folder.
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
call "%ROOT%\env.bat"
cd /d "%ROOT%\webui"
if not exist "%ROOT%\.venv\Scripts\python.exe" (
  echo [ERROR] Python env not found: %ROOT%\.venv\Scripts\python.exe
  echo See "deploy_readme.txt" in the project root for setup steps.
  pause
  exit /b 1
)
"%ROOT%\.venv\Scripts\python.exe" app.py > "%ROOT%\webui\run.log" 2>&1
rem kill the bundled llama-server (local translation model) so its port is free next time
set "RC=%ERRORLEVEL%"
taskkill /f /im llama-server.exe >nul 2>&1
if not "%RC%"=="0" (
  echo.
  echo [ERROR] WebUI exited with code %RC%. See webui\run.log for details.
  rem 等 20 秒自动关窗：既够看清报错，又不会因为异常退出留下卡住的窗口
  timeout /t 20 >nul 2>&1
)
endlocal
