@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
where py >nul 2>&1
if errorlevel 1 (
  echo Python 3.10 or newer and the Windows Python launcher are required.
  exit /b 1
)
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)"
if errorlevel 1 (
  echo Python 3.10 or newer is required.
  exit /b 1
)
py -3 "%~dp0tools\bootstrap.py" %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo Initialization failed. Please check the messages above.
exit /b %RESULT%
