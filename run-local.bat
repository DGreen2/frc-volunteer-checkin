@echo off
rem Serves the docs folder (the website) at http://127.0.0.1:8765 and opens index.html in your default browser.
rem Close this window (or press Ctrl+C) to stop the server.
cd /d "%~dp0docs"

set PORT=8765
rem NOTE: use "localhost" (not 127.0.0.1): Google sign-in only accepts localhost as a local origin.
set URL=http://localhost:%PORT%/index.html

rem Find Python (the "py" launcher or "python")
set PY=
where py >nul 2>nul && set PY=py
if not defined PY ( where python >nul 2>nul && set PY=python )
if not defined PY (
  echo Python was not found. Install it from https://www.python.org/downloads/ and try again.
  pause
  exit /b 1
)

rem Open the browser after a short delay so the server is up first
start "" cmd /c "timeout /t 2 /nobreak >nul & start "" %URL%"

echo Serving %cd% at %URL%
echo Press Ctrl+C or close this window to stop.
%PY% -m http.server %PORT% --bind 127.0.0.1
