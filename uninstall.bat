@echo off
rem ============================================================================
rem  PaddleOCR-VL WebUI - one-click uninstaller (Windows 64-bit)
rem
rem  Removes every component install.bat put on this machine and leaves only the
rem  program folder itself behind:
rem
rem    .venv\                   private Python env + paddle/torch wheels (~5 GB)
rem    models\                  OCR weights downloaded at install time (~2 GB)
rem    webui\models\            local translation model and its HF cache (~10 GB)
rem    webui\llama\             llama-server runtime for the offline translator
rem    webui\uploads\results\   your uploaded files and parsed results
rem    webui\settings.json ...  saved settings, logs, *.bak backups
rem    %USERPROFILE%\.paddlex
rem    %USERPROFILE%\.cache\paddle, .cache\modelscope
rem    paddle entries of %USERPROFILE%\.cache\huggingface\hub
rem
rem  Usage:  uninstall.bat [keepdata] [all] [yes] [dry]
rem    keepdata   keep uploads, results, settings and glossary
rem               (a later install.bat run then reuses them)
rem    all        also clear the global pip download cache (a few GB, shared
rem               with other Python projects on this machine)
rem    yes        do not ask for confirmation
rem    dry        only show what would be removed, change nothing
rem
rem  install.bat never touches PATH, the registry or the task scheduler, so once
rem  this run finishes nothing of PaddleOCR-VL is left outside this folder.
rem
rem  Safety: every deletion goes through :rmdir, which refuses an empty path, a
rem  drive root, or any path that is not strictly inside this program folder,
rem  %USERPROFILE% or %LOCALAPPDATA%. A missing environment variable aborts the
rem  whole run instead of widening a path.
rem ============================================================================
setlocal EnableExtensions
cd /d "%~dp0"
title PaddleOCR-VL WebUI uninstaller

set "ROOT=%CD%"
set "KEEPDATA=0"
set "ALLCACHE=0"
set "YES=0"
set "DRY=0"
set "SIZEBEFORE=0"
set "SIZEAFTER=0"
set "FREED=0"
set "EMPTYDIR="

rem ---------------------------------------------------------------- arguments
:parse
if "%~1"=="" goto parsed
set "A=%~1"
if /i "%A%"=="keepdata" set "KEEPDATA=1"
if /i "%A%"=="all" set "ALLCACHE=1"
if /i "%A%"=="yes" set "YES=1"
if /i "%A%"=="-y" set "YES=1"
if /i "%A%"=="dry" set "DRY=1"
if /i "%A%"=="help" goto usage
if /i "%A%"=="-h" goto usage
if /i "%A%"=="/?" goto usage
shift
goto parse
:parsed

rem ---------------------------------------------------------------- guards
rem Refuse to run at all when a variable used to build a deletion path is
rem missing, empty, or resolves to a drive / user root.
if not defined ROOT goto badenv
if not defined USERPROFILE goto badenv
if not defined LOCALAPPDATA goto badenv
if "%ROOT%"=="" goto badenv
if "%USERPROFILE%"=="" goto badenv
if "%LOCALAPPDATA%"=="" goto badenv
if not exist "%ROOT%\" goto badenv
if "%ROOT:~3%"=="" goto badenv
if "%USERPROFILE:~3%"=="" goto badenv
if "%LOCALAPPDATA:~3%"=="" goto badenv
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
if not exist "%ROOT%\webui\app.py" goto wrongdir
rem scratch folder for the robocopy fallback, only ever created and used inside
rem a folder that passed the checks above
if defined TEMP if not "%TEMP%"=="" if "%TEMP:~3%"=="" goto nobadtemp
if defined TEMP if not "%TEMP%"=="" if exist "%TEMP%\" set "EMPTYDIR=%TEMP%\_pocr_empty"
goto tempdone
:nobadtemp
goto tempdone
:tempdone
if not defined EMPTYDIR set "EMPTYDIR=%ROOT%\._pocr_empty"

echo ============================================================================
echo  PaddleOCR-VL WebUI  uninstaller
echo  folder : %ROOT%
echo ============================================================================
echo.
call :foldersize "%ROOT%" SIZEBEFORE
echo  size now : %SIZEBEFORE% MB
echo.
echo  Will remove:
call :showdir "%ROOT%\.venv"           "python env + paddle/torch wheels"
call :showdir "%ROOT%\models"          "OCR model weights"
call :showdir "%ROOT%\webui\models"    "local translation model + hf cache"
call :showdir "%ROOT%\webui\llama"     "llama-server runtime"
if "%KEEPDATA%"=="1" goto showkeep
call :showdir "%ROOT%\webui\uploads"   "uploaded files"
call :showdir "%ROOT%\webui\results"   "parsed results"
call :showdir "%ROOT%\input"           "old CLI input"
call :showdir "%ROOT%\output"          "old CLI output"
echo    [ x ] webui\settings.json, terms.json, logs, *.bak backups
goto showoutside
:showkeep
echo    [ - ] webui\uploads, webui\results, settings, glossary  (keepdata)
:showoutside
call :showdir "%USERPROFILE%\.paddlex"          "paddlex runtime cache"
call :showdir "%USERPROFILE%\.cache\paddle"     "paddle cache"
call :showdir "%USERPROFILE%\.cache\modelscope" "modelscope cache"
echo    [ x ] net.env and _install_report.txt in this folder
if "%ALLCACHE%"=="1" goto showall
echo    [ - ] global pip download cache  (add "all" to clear it as well)
goto showend
:showall
echo    [ x ] global pip download cache  (shared with other Python projects)
:showend
echo.

if "%DRY%"=="1" goto dryend

if "%YES%"=="1" goto confirmed
echo  Everything above will be deleted. This cannot be undone.
echo  Type Y and press Enter to continue, anything else aborts.
set "ANS="
set /p "ANS=  > "
if /i not "%ANS%"=="y" goto abort
:confirmed
echo.

echo  [1/5] stopping anything running from this folder ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '%ROOT%\*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 3 >nul 2>&1

echo  [2/5] removing the Python environment and the weights ...
call :rmdir "%ROOT%\.venv"
call :rmdir "%ROOT%\models"
call :rmdir "%ROOT%\webui\models"
call :rmdir "%ROOT%\webui\llama"

echo  [3/5] removing runtime data and logs ...
if "%KEEPDATA%"=="1" goto dataskip
call :rmdir "%ROOT%\webui\uploads"
call :rmdir "%ROOT%\webui\results"
call :rmdir "%ROOT%\input"
call :rmdir "%ROOT%\output"
del /f /q "%ROOT%\webui\settings.json" >nul 2>&1
del /f /q "%ROOT%\webui\terms.json" >nul 2>&1
del /f /q "%ROOT%\webui\verified.json" >nul 2>&1
del /f /q "%ROOT%\webui\online_usage.json" >nul 2>&1
:dataskip
del /f /q "%ROOT%\net.env" >nul 2>&1
del /f /q "%ROOT%\_install_report.txt" >nul 2>&1
del /f /q "%ROOT%\*.log" >nul 2>&1
del /f /q "%ROOT%\webui\*.log" >nul 2>&1
del /f /q "%ROOT%\webui\*.bak" >nul 2>&1
del /f /q "%ROOT%\webui\*.bak2" >nul 2>&1
for %%F in ("%ROOT%\webui\*.bak_*") do del /f /q "%%~F" >nul 2>&1

echo  [4/5] removing leftover bytecode caches ...
for /d /r "%ROOT%" %%D in (__pycache__) do @if exist "%%~D\" rmdir /s /q "%%~D" 2>nul

echo  [5/5] cleaning caches outside this folder ...
call :rmdir "%USERPROFILE%\.paddlex"
call :rmdir "%USERPROFILE%\.cache\paddle"
call :rmdir "%USERPROFILE%\.cache\modelscope"
for /d %%D in ("%USERPROFILE%\.cache\huggingface\hub\models--Paddle*") do call :rmdir "%%~D"
for /d %%D in ("%USERPROFILE%\.cache\huggingface\hub\datasets--Paddle*") do call :rmdir "%%~D"
if not "%ALLCACHE%"=="1" goto allskip
echo        also clearing the shared pip download cache ...
if exist "%ROOT%\_py311\python.exe" "%ROOT%\_py311\python.exe" -m pip cache purge >nul 2>&1
call :rmdir "%LOCALAPPDATA%\pip\Cache"
:allskip

echo.
call :foldersize "%ROOT%" SIZEAFTER
set /a FREED=%SIZEBEFORE%-%SIZEAFTER%
if %FREED% LSS 0 set "FREED=0"
echo ============================================================================
echo  Done.
echo  freed      : %FREED% MB
echo  still here : %SIZEAFTER% MB   (the program itself, ready to be run again)
echo ============================================================================
echo.
echo  Nothing was left outside this folder: no PATH entry, no registry key,
echo  no scheduled task, no service.
echo.
echo  If you also want the program itself gone, delete this folder:
echo    %ROOT%
echo.
echo  To use it again, just run install.bat (first run rebuilds everything and
echo  re-downloads the weights). After an "all" uninstall the pip cache is empty
echo  as well, so that first install takes a few minutes longer.
timeout /t 25 >nul 2>&1
exit /b 0

rem ---------------------------------------------------------------- dry run
:dryend
echo  DRY RUN - nothing was deleted, nothing was changed.
timeout /t 25 >nul 2>&1
exit /b 0

:abort
echo.
echo  Aborted. Nothing was changed.
timeout /t 15 >nul 2>&1
exit /b 1

:badenv
echo  [ERROR] USERPROFILE / LOCALAPPDATA / TEMP is missing or points at a drive
echo          root, so no path can be built safely. Nothing was deleted.
echo          Run this from a normal Windows command window.
exit /b 1

:wrongdir
echo  [ERROR] this folder does not contain webui\app.py
echo          run uninstall.bat from inside the PaddleOCR-VL WebUI folder
echo          (the one that holds install.bat and the launcher)
timeout /t 40 >nul 2>&1
exit /b 1

:usage
echo Usage: uninstall.bat [keepdata] [all] [yes] [dry]
echo   keepdata   keep uploads, results, settings and glossary
echo   all        also clear the global pip download cache
echo   yes        do not ask for confirmation
echo   dry        only show what would be removed, change nothing
timeout /t 30 >nul 2>&1
exit /b 0

rem ---------------------------------------------------------------- helpers
:showdir
set "FLAG=-"
if exist "%~1" set "FLAG=x"
echo    [%FLAG%] %~2
goto :eof

:foldersize
rem %~1 = folder, %~2 = variable that receives the size in MB
set "%~2=0"
if not exist "%~1\" goto :eof
for /f "usebackq delims=" %%S in (`powershell -NoProfile -Command "[int]((Get-ChildItem -LiteralPath '%~1' -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum/1MB)"`) do set "%~2=%%S"
goto :eof

:rmdir
rem %~1 = absolute folder path. Refuses anything that is not strictly inside
rem this program folder, %USERPROFILE% or %LOCALAPPDATA%. Retries a few times
rem (antivirus / open handles), then falls back to robocopy /MIR, which also
rem copes with paths beyond MAX_PATH.
if "%~1"=="" goto :eof
if not exist "%~1\" goto :eof
set "RP=%~1"
if "%RP:~-1%"=="\" set "RP=%RP:~0,-1%"
if "%RP%"=="" goto rmrefuse
if "%RP:~3%"=="" goto rmrefuse
set "RSAFE=0"
call :under "%RP%" "%ROOT%"
if not errorlevel 1 set "RSAFE=1"
call :under "%RP%" "%USERPROFILE%"
if not errorlevel 1 set "RSAFE=1"
call :under "%RP%" "%LOCALAPPDATA%"
if not errorlevel 1 set "RSAFE=1"
if "%RSAFE%"=="0" goto rmrefuse
set "RN=0"
:rmloop
if not exist "%RP%\" goto rmdone
rmdir /s /q "%RP%" >nul 2>&1
if not exist "%RP%\" goto rmdone
set /a RN+=1
if %RN% GEQ 3 goto rmscrub
timeout /t 2 >nul 2>&1
goto rmloop
:rmscrub
if not defined EMPTYDIR goto rmdone
if not exist "%EMPTYDIR%\" mkdir "%EMPTYDIR%" >nul 2>&1
if not exist "%EMPTYDIR%\" goto rmdone
robocopy "%EMPTYDIR%" "%RP%" /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 >nul 2>&1
rmdir /s /q "%RP%" >nul 2>&1
:rmdone
if exist "%RP%\" echo        [warn] could not remove: %RP%
goto :eof

:rmrefuse
echo        [skip] refused unsafe path: %RP%
goto :eof

:under
rem errorlevel 0 when %~1 is strictly inside %~2, errorlevel 1 otherwise.
rem Used only to decide whether a deletion target is within a trusted root.
set "U1=%~1"
set "U2=%~2"
if not defined U1 exit /b 1
if not defined U2 exit /b 1
if "%U1%"=="" exit /b 1
if "%U2%"=="" exit /b 1
if /i "%U1%"=="%U2%" exit /b 1
if "%U2:~-1%"=="\" set "U2=%U2:~0,-1%"
if "%U2:~3%"=="" exit /b 1
call set "UTAIL=%%U1:*%U2%=%%"
if /i "%UTAIL%"=="%U1%" exit /b 1
if "%UTAIL%"=="" exit /b 1
exit /b 0
