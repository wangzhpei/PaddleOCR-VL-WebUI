@echo off
rem PaddleOCR-VL WebUI environment settings (keep this file ASCII-only)
set "ROOT=%~dp0"
set "PADDLE_PDX_CACHE_HOME=%ROOT%models"
set "PADDLE_PDX_MODEL_SOURCE=BOS"
set "PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True"
set "HF_HOME=%ROOT%models\hf"
set "MODELSCOPE_CACHE=%ROOT%models\modelscope"
set "PADDLEOCR_HOME=%ROOT%"
set "PATH=%ROOT%.venv\Scripts;%PATH%"

rem net.env is written by install.bat (net_detect.py): it keeps the download
rem source that was fastest from this machine. Let it override the default.
if exist "%ROOT%net.env" for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%ROOT%net.env") do (
  if /i "%%A"=="PADDLE_PDX_MODEL_SOURCE" set "PADDLE_PDX_MODEL_SOURCE=%%B"
)
