@echo off
rem ---------------------------------------------------------------
rem  dsnovel-app launcher.
rem  ASCII ONLY on purpose: cmd.exe reads a .bat/.cmd byte by byte in
rem  the system codepage (GBK here), so UTF-8 Chinese in this file gets
rem  cut in half and the script dies with "... is not recognized".
rem  Saving it as GBK does not help either (tested). Chinese goes in the
rem  README and the web page, never here.
rem
rem  Safe to double-click repeatedly:
rem    - already running  -> just opens the browser, exits quietly
rem    - not running      -> starts the server and waits in this window
rem  Close this window to quit the server.
rem ---------------------------------------------------------------
setlocal
cd /d "%~dp0"
title novel de-AI workbench

set "NODE="
for %%I in (node.exe) do if not defined NODE set "NODE=%%~$PATH:I"
if not defined NODE if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"

if not defined NODE (
  echo [x] node.exe not found. Install Node.js or add it to PATH.
  echo.
  pause
  exit /b 1
)

echo ================================================
echo   novel de-AI workbench
echo ================================================
echo.

rem -- node argv[2] = node.exe path, argv[3] = first real arg -- so use %2.
rem    No port given? fall back to the port the running server recorded.
set "WPORT=%~2"
rem A plain double-click / shortcut passes exactly one arg (the port); %~2 is then
rem empty and we used to fall through to port.txt. A stale port.txt (left behind by
rem a test instance on another port) would then silently win and the shortcut would
rem open the wrong port. So try %~1 first, and only accept pure digits.
if "%WPORT%"=="" set "WPORT=%~1"
echo(%WPORT%|findstr /r "^[0-9][0-9]*$" >nul 2>&1 || set "WPORT="
if "%WPORT%"=="" (
  set "WPORT="
  if exist "%~dp0port.txt" set /p WPORT=<"%~dp0port.txt"
)
if "%WPORT%"=="" set "WPORT=8788"

"%NODE%" server.mjs --open %WPORT%
set "RC=%ERRORLEVEL%"

if "%RC%"=="0" (
  echo.
  echo Already running - opened it in your browser. You can close this window.
  timeout /t 3 >nul
  exit /b 0
)

echo Starting local workbench on port %WPORT% ...
echo Close this window to quit.
echo.

set "DSNOVEL_PORT=%WPORT%"
"%NODE%" server.mjs
set "RC=%ERRORLEVEL%"

if "%RC%"=="4" (
  rem rc 4 = another workbench owns the same data (draft/ledger). server.mjs
  rem already printed what to do; do NOT pause with an error banner here.
  echo.
  echo Already running on this data - nothing to start. See the notes above.
  timeout /t 5 >nul
  exit /b 0
)

if not "%RC%"=="0" (
  echo.
  echo [x] server exited with code %RC%
  pause
)
exit /b %RC%
