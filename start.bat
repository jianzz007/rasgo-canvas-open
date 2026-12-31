@echo off
setlocal enableextensions
title Rasgo Canvas (Open Edition) - Launcher
cd /d "%~dp0"

echo ============================================
echo    Rasgo Canvas (Open Edition) - Launcher
echo ============================================
echo.

if not defined HOST set "HOST=127.0.0.1"
set "RASGO_LOCAL_OPEN=1"

where node >nul 2>nul
if errorlevel 1 goto :node_missing

for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
echo [OK] Node.js detected: %NODE_VER%

if defined PORT goto :port_ready
set "PORT=3230"
netstat -ano 2>nul | findstr /R /C:":3230 .*LISTENING" >nul
if errorlevel 1 goto :port_ready
echo [INFO] Port 3230 is busy; switching Open Edition to port 3240.
set "PORT=3240"
netstat -ano 2>nul | findstr /R /C:":3240 .*LISTENING" >nul
if errorlevel 1 goto :port_ready
echo [INFO] Port 3240 is busy; switching Open Edition to port 3250.
set "PORT=3250"

:port_ready
echo [INFO] Target URL: http://%HOST%:%PORT%/
echo.

if exist "node_modules\express" goto :srv_deps_ok
echo [1/3] Installing server dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail_srv

:srv_deps_ok
if exist "canvas-app\node_modules\vite" goto :web_deps_ok
echo [2/3] Installing frontend dependencies (first run may take 1-2 min)...
pushd "canvas-app"
call npm install --legacy-peer-deps --no-audit --no-fund
set "WEB_ERR=%ERRORLEVEL%"
popd
if not "%WEB_ERR%"=="0" goto :fail_web

:web_deps_ok
if exist "canvas-app\dist\index.html" goto :build_ok
echo [3/3] Building frontend (first run may take 1-3 min)...
pushd "canvas-app"
call npm run build
set "BLD_ERR=%ERRORLEVEL%"
popd
if not "%BLD_ERR%"=="0" goto :fail_build

:build_ok
echo.
echo Starting Rasgo Canvas server on http://%HOST%:%PORT%/ ...
start "Rasgo-Canvas-Open-Server" /D "%~dp0" cmd /k "set HOST=%HOST%&& set PORT=%PORT%&& set RASGO_LOCAL_OPEN=1&& node server\index.js"
echo Waiting for server to start...
ping 127.0.0.1 -n 4 >nul
start "" "http://%HOST%:%PORT%/"
echo.
echo [DONE] Opened http://%HOST%:%PORT%/ (local no-login mode).
echo        Close the "Rasgo-Canvas-Open-Server" window to stop the server.
echo.
pause
endlocal
exit /b 0

:node_missing
echo [ERROR] Node.js 22.5+ not found. Please install from https://nodejs.org/
pause
endlocal
exit /b 1

:fail_srv
echo.
echo [ERROR] Server npm install failed. Check network/proxy and retry.
pause
endlocal
exit /b 1

:fail_web
echo.
echo [ERROR] Frontend npm install failed. Check network/proxy and retry.
pause
endlocal
exit /b 1

:fail_build
echo.
echo [ERROR] Frontend build failed. Check the output above.
pause
endlocal
exit /b 1
