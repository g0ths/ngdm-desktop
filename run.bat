@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set ROOT=%CD%
set ELECTRON_DIR=%ROOT%\node_modules\electron\dist
set EXE=%ELECTRON_DIR%\electron.exe
set LOG=%ROOT%\launch.log
echo ========================================
echo   NGDM Desktop Launcher
echo ========================================
echo.
if not exist "%EXE%" goto :noelectron
if not exist "%ROOT%\package.json" goto :nopkg
if not exist "%ROOT%\vendor\libmpv\windows-x64\libmpv-2.dll" goto :novendor
if exist "%ROOT%\dist\index.html" goto :haveweb
echo [1/3] building frontend...
call npx vite build
if errorlevel 1 goto :buildfail
goto :envready
:haveweb
echo [1/3] frontend ready
:envready
echo [2/3] preparing environment...
set ELECTRON_RUN_AS_NODE=
set ELECTRON_NO_ATTACH_CONSOLE=
set OXFUN_LIBMPV_ANGLE_DIR=%ELECTRON_DIR%
set VS_FI=%ROOT%\vendor\frame-interpolation\windows-x64
set VSSCRIPT_PATH=%VS_FI%\VSScript.dll
set PYTHONNOUSERSITE=1
set PYTHONDONTWRITEBYTECODE=1
set PYTHONHOME=
set PYTHONPATH=
set PATH=%VS_FI%;%VS_FI%\Lib\site-packages;%VS_FI%\vs-plugins\vsort;%PATH%
echo [3/3] launching...
echo === launch === > "%LOG%"
echo OXFUN_LIBMPV_ANGLE_DIR=%OXFUN_LIBMPV_ANGLE_DIR% >> "%LOG%"
"%EXE%" . --disable-gpu-sandbox >> "%LOG%" 2>&1
set RC=%errorlevel%
echo. >> "%LOG%"
echo === exit %RC% === >> "%LOG%"
echo.
echo ----------------------------------------
echo   exit code: %RC%
echo ----------------------------------------
if "%RC%"=="0" goto :done
echo.
echo [FAILED] exit code %RC%
echo.
if "%RC%"=="3221225477" echo   0xC0000005 access violation - no interactive desktop session
if "%RC%"=="-1073741819" echo   0xC0000005 access violation - no interactive desktop session
if "%RC%"=="2147483651" echo   0x80000003 breakpoint - ELECTRON_RUN_AS_NODE not cleared
if "%RC%"=="-2147483645" echo   0x80000003 breakpoint - check ELECTRON_RUN_AS_NODE or run: icacls "%ELECTRON_DIR%" /grant "*S-1-15-2-2:(OI)(CI)(RX)" /T /Q
echo.
echo Log file: %LOG%
if not exist "%LOG%" echo   (log not created - crashed before writing)
if exist "%LOG%" type "%LOG%"
echo.
echo Tip: run  node scripts\doctor.mjs  first
goto :done
:buildfail
echo [ERROR] frontend build failed
goto :done
:noelectron
echo [ERROR] Electron not installed - run: npm install
goto :done
:nopkg
echo [ERROR] package.json missing - put this file in ngdm-app folder
goto :done
:novendor
echo [ERROR] libmpv missing - run: node scripts\setup-vendor.mjs "OXFUN_DIR"
goto :done
:done
echo.
pause
endlocal
exit /b 0
