@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo [INFO] Virtual environment .venv not found. Creating and installing base packages...
  where py >nul 2>nul
  if %errorlevel%==0 (
    py -3 -m venv .venv
  ) else (
    python -m venv .venv
  )
  if %errorlevel% NEQ 0 (
    echo [ERROR] Python 3.10/3.11 not found. Run install_windows.bat after installing Python.
    pause
    exit /b 1
  )
  call .venv\Scripts\activate.bat
  python -m pip install --upgrade pip
  pip install -r requirements.txt
) else (
  call .venv\Scripts\activate.bat
)

python -c "import fastapi, uvicorn" >nul 2>nul
if %errorlevel% NEQ 0 (
  echo Installing base FastAPI server requirements...
  pip install -r requirements.txt
)

where ffmpeg >nul 2>nul
if %errorlevel% NEQ 0 (
  echo [WARNING] FFmpeg not found on PATH. Install via: winget install Gyan.FFmpeg
)

echo.
echo ============================================================================
echo  Sonance Local Voice Cloning Backend
echo  URL (Loopback Only): http://127.0.0.1:8000
echo  Health Check:        http://127.0.0.1:8000/health
echo ============================================================================
if exist ".env" (
  echo [OK] Loading credentials from python-backend\.env
) else (
  echo [INFO] No python-backend\.env found ^(run install_windows.bat to generate SONANCE_CLONE_API_KEY^).
)
echo.

uvicorn app:app --host 127.0.0.1 --port 8000
pause
