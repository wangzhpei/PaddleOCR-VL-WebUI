@echo off
rem ============================================================================
rem  PaddleOCR-VL WebUI - one-click installer (Windows 64-bit)
rem  Creates .venv, picks the right PaddlePaddle build for your GPU, installs
rem  requirements, verifies everything and downloads the OCR weights.
rem
rem  Usage:  install.bat [cu118^|cu126^|cu129^|cpu] [cn^|intl] [nopreload] [dry]
rem    cu1xx      force a specific CUDA build (default: auto-detect)
rem    cn         force mainland-China sources (Tsinghua PyPI mirror + BOS)
rem    intl       force overseas sources (pypi.org + HuggingFace)
rem    nopreload  skip the ~2 GB OCR weight download during install
rem    dry        only print what would happen, change nothing
rem
rem  Python: the package ships a private CPython 3.11 in .\_py311, so nothing has
rem  to be installed by hand. Only if that folder is missing (e.g. an older
rem  package) does it fall back to a local 3.11, then to an automatic download.
rem
rem  No cn/intl given: net_detect.py measures every source and picks the fastest,
rem  the result is stored in net.env so later runs and the WebUI reuse it.
rem
rem  Chinese guide: README.md
rem ============================================================================
setlocal EnableExtensions
cd /d "%~dp0"
title PaddleOCR-VL WebUI installer

set "CUDA=auto"
set "FORCE="
set "PRELOAD=1"
set "DRY=0"
set "SYSPY="
set "VPY=%CD%\.venv\Scripts\python.exe"
set "CHK=%CD%\install_check.py"
set "BUNDLED=%CD%\_py311\python.exe"
set "PYOK=import sys,struct;raise SystemExit(0 if sys.version_info[:2]==(3,11) and struct.calcsize('P')==8 else 1)"
set "PIPIDX="
set "PADDLEIDX="
set "PADDLEPKG="
set "PADDLENAME="
set "PADDLEFB=0"

rem ---------------------------------------------------------------- arguments
:parse
if "%~1"=="" goto parsed
set "A=%~1"
if /i "%A%"=="cu118" set "CUDA=cu118"
if /i "%A%"=="cu126" set "CUDA=cu126"
if /i "%A%"=="cu129" set "CUDA=cu129"
if /i "%A%"=="cpu" set "CUDA=cpu"
if /i "%A%"=="cn" set "FORCE=cn"
if /i "%A%"=="intl" set "FORCE=intl"
if /i "%A%"=="nopreload" set "PRELOAD=0"
if /i "%A%"=="dry" set "DRY=1"
if /i "%A%"=="help" goto usage
if /i "%A%"=="-h" goto usage
if /i "%A%"=="/?" goto usage
shift
goto parse
:parsed

echo ============================================================================
echo  PaddleOCR-VL WebUI  installer
echo  folder : %CD%
echo  options: cuda=%CUDA%  source=%FORCE%  preload=%PRELOAD%  dry=%DRY%
echo ============================================================================
echo.

rem ---------------------------------------------------------------- 1. python
echo [1/6] locating Python 3.11 (64-bit) ...
rem prefer the private Python shipped inside this folder (.\_py311)
if not exist "%BUNDLED%" goto try311
"%BUNDLED%" -c "%PYOK%" >nul 2>&1
if errorlevel 1 goto try311
set "SYSPY=%BUNDLED%"
echo       using the private Python bundled in this folder
goto pydone
:try311
for /f "usebackq delims=" %%P in (`py -3.11 -c "import sys;print(sys.executable)" 2^>nul`) do set "SYSPY=%%P"
if not defined SYSPY for /f "usebackq delims=" %%P in (`python -c "import sys;print(sys.executable)" 2^>nul`) do set "SYSPY=%%P"
if not defined SYSPY goto autopy
"%SYSPY%" -c "%PYOK%" >nul 2>&1
if not errorlevel 1 goto pydone
rem the one found on the system is not 3.11 (often 3.13) - fetch our own copy
set "SYSPY="
:autopy
if "%DRY%"=="1" goto pydry
echo       no usable Python 3.11 here - fetching a private copy (about 25 MB) ...
echo       it is unpacked into  %CD%\_py311  and never touches the system PATH.
powershell -NoProfile -ExecutionPolicy Bypass -File "%CD%\get_python.ps1" -TargetDir "%CD%\_py311"
if errorlevel 1 goto nopython
set "SYSPY=%BUNDLED%"
:pydone
if not exist "%SYSPY%" goto nopython
echo       ok: %SYSPY%
set "PYRUN=%VPY%"
if not exist "%VPY%" set "PYRUN=%SYSPY%"
for /f "usebackq delims=" %%F in (`powershell -NoProfile -Command "[int]((Get-PSDrive ('%CD:~0,1%')).Free/1GB)" 2^>nul`) do set "FREEGB=%%F"
if defined FREEGB echo       free space on this drive: %FREEGB% GB (this needs about 10 GB)
if defined FREEGB if %FREEGB% LSS 10 echo       [warn] disk is tight - the install may fail part-way
echo.
goto step2
:pydry
echo       [dry] no usable Python 3.11 - would download python-3.11.9-amd64.exe into _py311
echo       [dry] without a Python nothing else can be probed, stopping here.
exit /b 0

rem ---------------------------------------------------------------- 2. network
rem  Probe first: every later download uses the fastest source found here.
rem  The choice lands in net.env, and the WebUI reads the same file at startup.
:step2
echo [2/6] checking which download sources are fastest from here ...
echo       (each source is tried twice, 5 s timeout - takes a few seconds)
set "NETENV=%CD%\net.env"
set "FARG="
if "%FORCE%"=="cn" set "FARG=--force cn"
if "%FORCE%"=="intl" set "FARG=--force intl"
if "%DRY%"=="1" set "NETENV=%TEMP%\pocrvl_net_dry.env"
"%SYSPY%" "%CD%\net_detect.py" --write --quiet --out "%NETENV%" %FARG%
if errorlevel 1 goto netfail
set "PIPIDX="
set "PADDLEFB=0"
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%NETENV%") do (
  if /i "%%A"=="PIP_INDEX" set "PIPIDX=-i %%B"
  if /i "%%A"=="PADDLE_FALLBACK" set "PADDLEFB=%%B"
)
if "%DRY%"=="1" del "%NETENV%" >nul 2>&1
if not defined PIPIDX set "PIPIDX=-i https://pypi.org/simple"
echo.

rem ---------------------------------------------------------------- 3. cuda tag
rem AUTOCUDA=1 means we picked the build ourselves; only then may step 6 swap
rem it after the fact. An explicit "install.bat cpu" is always respected.
set "AUTOCUDA=0"
set "PRELOAD_ORIG=%PRELOAD%"
if /i not "%CUDA%"=="auto" goto havetag
set "AUTOCUDA=1"
"%PYRUN%" "%CHK%" --detect-cuda > "%TEMP%\pocrvl_cuda.txt" 2>nul
set "CUDA="
set /p CUDA=<"%TEMP%\pocrvl_cuda.txt"
del "%TEMP%\pocrvl_cuda.txt" >nul 2>&1
if not defined CUDA set "CUDA=cpu"
:havetag

if /i "%CUDA%"=="cpu" goto cputag
set "PADDLEIDX=https://www.paddlepaddle.org.cn/packages/stable/%CUDA%/"
set "PADDLEPKG=paddlepaddle-gpu==3.2.1"
set "PADDLENAME=paddlepaddle-gpu"
goto tagdone
:cputag
set "PADDLEIDX=https://www.paddlepaddle.org.cn/packages/stable/cpu/"
set "PADDLEPKG=paddlepaddle==3.2.1"
set "PADDLENAME=paddlepaddle"
:tagdone
set "PADDLEARG=-i %PADDLEIDX%"
if "%PADDLEFB%"=="1" call :paddlefallback

rem CPU build: local OCR is unusably slow on CPU (minutes per page),
rem so skip the 2 GB weights; such machines should use the online engine.
if /i not "%CUDA%"=="cpu" goto preloadok
if "%PRELOAD%"=="0" goto preloadok
echo       CPU build: skipping the 2 GB OCR weights (local OCR is unusable on CPU,
echo                  use the online engine instead)
set "PRELOAD=0"
:preloadok

echo [3/6] PaddlePaddle build: %CUDA%  (%PADDLENAME%)
rem Leave a paper trail: which card/driver was seen and why this build was picked.
rem ASCII only, so it survives any console code page.
set "REPORT=%CD%\_install_report.txt"
echo PaddleOCR-VL WebUI installer report > "%REPORT%"
echo folder : %CD% >> "%REPORT%"
echo options: cuda=%CUDA% source=%FORCE% preload=%PRELOAD% >> "%REPORT%"
echo. >> "%REPORT%"
"%PYRUN%" "%CHK%" --detect-info >> "%REPORT%" 2>&1
type "%REPORT%"
echo.
if "%DRY%"=="1" goto dryrun

rem ---------------------------------------------------------------- 4. venv
echo [4/6] virtual environment ...
if exist "%VPY%" echo       reusing existing .venv
if exist "%VPY%" goto havelenv
echo       creating .venv, about 20 seconds ...
"%SYSPY%" -m venv ".venv"
if errorlevel 1 goto fail
:havelenv
"%VPY%" -c "import sys;print('      python:', sys.version.split()[0])"
if errorlevel 1 goto fail
echo.

rem ---------------------------------------------------------------- 5. packages
echo [5/6] installing packages, 10-40 minutes on first run, about 5 GB ...
"%VPY%" -m pip install --upgrade pip %PIPIDX%
if errorlevel 1 goto fail

echo       installing %PADDLENAME% ...
"%VPY%" -m pip install %PADDLEPKG% %PADDLEARG%
if not errorlevel 1 goto deps
echo       [warn] the pinned build failed, retrying without the version pin ...
"%VPY%" -m pip install %PADDLENAME% %PADDLEARG%
if errorlevel 1 goto paddlefail
:deps
echo       installing requirements.txt ...
"%VPY%" -m pip install -r requirements.txt %PIPIDX%
if errorlevel 1 goto fail
echo.

rem ---------------------------------------------------------------- 6. verify
echo [6/6] verifying installation ...
"%VPY%" "%CHK%"
if errorlevel 1 goto fail
rem Self-heal: a laptop GPU that was asleep during detection makes us install the
rem CPU wheel, and then local OCR is dead on a machine that actually has a card.
rem Check again now that everything is on disk, and swap the wheel if needed.
call :gpufix
rem paddlex ocr extras: the PaddleOCR-VL pipeline class is decorated with
rem @pipeline_requires_extra("ocr"). If any of those packages is missing, the
rem pipeline cannot be built and the UI only shows the generic
rem "A dependency error occurred during pipeline creation". Check and heal here.
"%VPY%" "%CHK%" --verify-extras >> "%REPORT%" 2>&1
if errorlevel 3 goto extras
:extrasdone
rem Last gate: the exact import order webui/app.py uses (torch before paddle),
rem plus one real matmul on whatever device we ended up with.
echo       smoke test: import chain and one real matmul ...
"%VPY%" "%CHK%" --smoke >> "%REPORT%" 2>&1
if errorlevel 1 goto smokefail
:smokedone
rem Record what actually got installed - the number one support question is
rem "I have an NVIDIA card but the WebUI says CPU mode".
"%VPY%" -c "import paddle;print('Installed: paddle', paddle.__version__, '- cuda build:', paddle.is_compiled_with_cuda())" >> "%REPORT%" 2>&1
type "%REPORT%"
if "%PRELOAD%"=="0" goto done

rem v2.1.12: local OCR only runs on the GPU (CPU was dropped - minutes per page).
rem On a machine without an 8 GB+ NVIDIA card the WebUI offers the online engine
rem only, so pulling the 2 GB weights here would be pure waste.
rem v2.1.13: say what is happening before the quiet part. This step imports
rem paddle just to read the VRAM size, which takes a few seconds on a laptop -
rem without a line here the window looks frozen.
echo.
echo       checking local OCR support (needs an 8 GB+ NVIDIA card) ...
"%VPY%" "%CHK%" --local-cap
if errorlevel 1 (
  echo       online-only machine: skipping the 2 GB weights and the smoke test
  echo       online-only: this machine uses the online engine, weights and smoke test skipped >> "%REPORT%"
  goto done
)

echo.
echo       downloading the OCR weights, about 2 GB once, then a real OCR test ...
rem paddlex's own downloader is unreliable on some machines: _extract_tar_file
rem swallows extraction errors (it only prints "An error occurred: ..."), the
rem temp dir lives on %TEMP% and the result is moved across drives, and
rem "already downloaded" is decided by os.path.exists() - so a stray file named
rem like the model, or a half-extracted dir, makes every later run report
rem "Cannot open file ...\inference.json" forever. Validate first, clean the
rem leftovers, then fetch with our own downloader (temp on the same drive,
rem per-member extraction errors recorded, result verified before it is kept).
"%VPY%" "%CHK%" --check-models >> "%REPORT%" 2>&1
if errorlevel 4 "%VPY%" "%CHK%" --fix-models
"%VPY%" "%CHK%" --fetch-models
if errorlevel 1 echo       [warn] self-fetch failed, falling back to the paddlex downloader ...
"%VPY%" "%CHK%" --preload
if errorlevel 1 goto fail
goto done

rem ---------------------------------------------------------------- extras self-heal
rem Entered from step 6 when --verify-extras says the paddlex ocr extra is
rem incomplete. Installing the extra pulls exactly the packages that
rem @pipeline_requires_extra("ocr") insists on, and nothing else.
:extras
if "%DRY%"=="1" goto extrasdone
echo.
echo       [!] the paddlex OCR dependencies are incomplete.
echo           local recognition would stop with the generic message
echo           "A dependency error occurred during pipeline creation".
echo           installing them now ...
echo [extras] installing paddlex[ocr] >> "%REPORT%"
"%VPY%" -m pip install "paddlex[ocr]==3.8.0" %PIPIDX% >> "%REPORT%" 2>&1
if errorlevel 1 goto extrasfail
"%VPY%" "%CHK%" --verify-extras >> "%REPORT%" 2>&1
if errorlevel 3 goto extrasfail
echo Corrected: paddlex ocr extras were installed after the fact >> "%REPORT%"
echo       ok: the OCR dependencies are complete now.
goto extrasdone

:extrasfail
echo.
echo  [ERROR] the paddlex OCR dependencies are still incomplete.
echo          Local recognition will not work until they are installed.
echo          Try again on a better network:  install.bat cn
echo          Or install them by hand:
echo            .venv\Scripts\python.exe -m pip install "paddlex[ocr]==3.8.0"
echo          Details were written to  _install_report.txt
goto fail

rem ---------------------------------------------------------------- smoke failed
:smokefail
echo.
echo  [ERROR] the smoke test failed - this environment cannot run a pipeline.
echo          The line that failed is printed above: torch, paddle, paddlex or
echo          PaddleOCRVL. Details were written to  _install_report.txt
goto fail

rem ---------------------------------------------------------------- gpu self-heal
rem Called from step 6. Exit 2 from --verify-gpu means: this machine really does
rem have an NVIDIA adapter, but a CPU-only paddle got installed. That is the
rem laptop-GPU detection miss (the dGPU was asleep while we probed). Never leave
rem the user with a dead local-OCR install - swap in the GPU wheel on our own.
:gpufix
if "%DRY%"=="1" goto :eof
if "%AUTOCUDA%"=="0" goto :eof
if "%PADDLEFB%"=="1" goto :eof
if /i not "%CUDA%"=="cpu" goto :eof
"%VPY%" "%CHK%" --verify-gpu
if not errorlevel 2 goto :eof
echo.
echo       [!] an NVIDIA card is present, but the CPU-only build got installed.
echo           this is the known laptop-GPU detection miss - installing the GPU
echo           build now ...
echo.
rem Probe again now that everything is on disk (the dGPU is awake by now).
set "HEALTAG="
"%VPY%" "%CHK%" --detect-cuda > "%TEMP%\pocrvl_cuda_heal.txt" 2>nul
set /p HEALTAG=<"%TEMP%\pocrvl_cuda_heal.txt"
del "%TEMP%\pocrvl_cuda_heal.txt" >nul 2>&1
if not defined HEALTAG set "HEALTAG=cu118"
if /i "%HEALTAG%"=="cpu" set "HEALTAG=cu118"
echo           build chosen: %HEALTAG%
"%VPY%" -m pip uninstall -y paddlepaddle >nul 2>&1
"%VPY%" -m pip uninstall -y paddlepaddle-gpu >nul 2>&1
"%VPY%" -m pip install "paddlepaddle-gpu==3.2.1" -i https://www.paddlepaddle.org.cn/packages/stable/%HEALTAG%/
if errorlevel 1 goto gpuhealfail
"%VPY%" "%CHK%" --verify-gpu
if errorlevel 2 goto gpuhealfail
set "CUDA=%HEALTAG%"
set "PADDLEPKG=paddlepaddle-gpu==3.2.1"
set "PADDLENAME=paddlepaddle-gpu"
set "PADDLEARG=-i https://www.paddlepaddle.org.cn/packages/stable/%HEALTAG%/"
set "PRELOAD=%PRELOAD_ORIG%"
echo Corrected: the cpu build was replaced by %HEALTAG%, NVIDIA card confirmed after install >> "%REPORT%"
echo       ok: the GPU build is in place, the card will be used.
goto :eof

:gpuhealfail
echo.
echo       [!] the GPU build could not be installed - staying on the CPU build.
echo           The WebUI still works; local OCR stays slow, the online engine is
echo           the better choice. Check the network, or upgrade the NVIDIA driver
echo           to 576+ and run: install.bat cu129
goto :eof

rem ---------------------------------------------------------------- paddle CDN dead
:paddlefallback
set "PADDLEPKG=paddlepaddle==3.2.1"
set "PADDLENAME=paddlepaddle"
set "PADDLEARG=%PIPIDX%"
echo.
echo       [!] the Paddle GPU wheel CDN is unreachable from this network.
echo           falling back to the CPU build from PyPI - it runs, but slowly.
echo.
goto :eof

rem ---------------------------------------------------------------- dry run
:dryrun
echo ---------------------- DRY RUN - nothing will be changed ----------------------
if exist "%VPY%" echo   venv      : exists, would be reused
if not exist "%VPY%" echo   venv      : missing, would create it with %SYSPY%
echo   pip index : %PIPIDX%
echo   paddle    : "%VPY%" -m pip install %PADDLEPKG% %PADDLEARG%
echo   deps      : "%VPY%" -m pip install -r requirements.txt %PIPIDX%
echo   verify    : "%VPY%" "%CHK%"
echo   extras    : "%VPY%" "%CHK%" --verify-extras   (installs paddlex[ocr] if incomplete)
echo   smoke     : "%VPY%" "%CHK%" --smoke
if "%PRELOAD%"=="1" echo   preload   : "%VPY%" "%CHK%" --preload   downloads about 2 GB
if "%PRELOAD%"=="0" echo   preload   : skipped by nopreload
echo -------------------------------------------------------------------------------
goto done

rem ---------------------------------------------------------------- messages
:nopython
echo.
echo  [ERROR] could not get a Python 3.11 runtime.
echo.
echo          The package normally ships one in .\_py311 - if that folder is
echo          missing, the automatic download failed. Either way:
echo            1) check the network / proxy, then run install.bat again
echo            2) or download python-3.11.9-amd64.exe by hand from
echo               https://mirrors.huaweicloud.com/python/3.11.9/
echo               and unpack it into  %CD%\_py311
echo.
goto fail

:badpython
echo.
echo  [ERROR] found %SYSPY%
echo          but it is not CPython 3.11 - 64 bit, and the private copy could not
echo          be prepared. Delete the .\_py311 folder and run install.bat again.
goto fail

:netfail
echo.
echo  [ERROR] net_detect.py failed to run. Make sure the Python above has the
echo          standard library only - no extra packages are needed.
echo          You can also skip detection by running: install.bat cn
goto fail

:paddlefail
echo.
echo  [ERROR] PaddlePaddle could not be installed from the %CUDA% index.
echo          Mainland China: try install.bat cn
echo          Elsewhere     : try install.bat intl
echo          Or build the exact command at https://www.paddlepaddle.org.cn/install/quick
echo          then run: .venv\Scripts\python.exe -m pip install -r requirements.txt
timeout /t 60 >nul 2>&1
exit /b 1

:fail
echo.
echo  [ERROR] a step above failed. See README.md or deploy_readme.txt.
echo          Re-running install.bat is safe: steps that finished are skipped.
timeout /t 60 >nul 2>&1
exit /b 1

:done
echo.
echo ============================================================================
echo  Done. Start the WebUI by double-clicking  webui\run_webui.bat
echo  Then open  http://127.0.0.1:7860
echo.
echo  Detection details were saved to  _install_report.txt  in this folder.
echo  If the card was not detected, rerun:  install.bat cu118   (driver 452.39+)
echo  or upgrade the NVIDIA driver and rerun:  install.bat cu129
echo ============================================================================
timeout /t 20 >nul 2>&1
exit /b 0

:usage
echo Usage: install.bat [cu118^|cu126^|cu129^|cpu] [cn^|intl] [nopreload] [dry]
echo   cu1xx      force a CUDA build, default is auto-detect
echo   cn         force mainland-China sources
echo   intl       force overseas sources
echo   nopreload  do not download the ~2 GB OCR weights now
echo   dry        only show what would run, change nothing
timeout /t 30 >nul 2>&1
exit /b 0
