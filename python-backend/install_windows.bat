@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ============================================================================
echo  Sonance Local Voice Cloning Backend - Windows 10/11 Installer
echo ============================================================================
echo.

REM 1. Locate Python 3 (prefer py -3 launcher, fallback to python)
set "PY_CMD="
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 --version >nul 2>nul
  if %errorlevel%==0 set "PY_CMD=py -3"
)
if "%PY_CMD%"=="" (
  where python >nul 2>nul
  if %errorlevel%==0 set "PY_CMD=python"
)
if "%PY_CMD%"=="" (
  echo [ERROR] Python 3.10 or 3.11 was not found on PATH.
  echo Install Python 3.11 from https://www.python.org/downloads/windows/ ^(check "Add python.exe to PATH"^).
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('%PY_CMD% --version') do echo Using %%v

REM 2. Check FFmpeg availability
where ffmpeg >nul 2>nul
if %errorlevel% NEQ 0 (
  echo.
  echo [WARNING] FFmpeg was not found on PATH. MP3/MP4/M4A reference extraction needs FFmpeg.
  echo           Install it cleanly in PowerShell/CMD with: winget install Gyan.FFmpeg
  echo           Then reopen your terminal after installation.
  echo.
) else (
  echo [OK] FFmpeg detected on PATH.
)

REM 3. Create .venv if missing
if not exist ".venv\Scripts\python.exe" (
  echo.
  echo Creating Python virtual environment in python-backend\.venv ...
  %PY_CMD% -m venv .venv
  if %errorlevel% NEQ 0 (
    echo [ERROR] Failed to create virtual environment.
    pause
    exit /b 1
  )
)

call .venv\Scripts\activate.bat
python -m pip install --upgrade pip

REM 4. Detect NVIDIA GPU vs CPU mode
set "GPU_MODE=cpu"
where nvidia-smi >nul 2>nul
if %errorlevel%==0 (
  echo.
  echo [OK] NVIDIA GPU driver detected:
  nvidia-smi --query-gpu=name,memory.total --format=csv,noheader
  set "GPU_MODE=cuda"
) else (
  echo.
  echo [INFO] No NVIDIA GPU detected via nvidia-smi. CPU-only mode will be configured.
)

echo.
echo Select PyTorch compute runtime:
echo   [1] Auto-detected ^(%GPU_MODE%^)
echo   [2] NVIDIA CUDA 12.4 GPU ^(Recommended if you have RTX 30/40/50 series GPU^)
echo   [3] CPU-only ^(Works on any Windows 10/11 PC without NVIDIA GPU^)
set /p TORCH_CHOICE="Enter choice [1/2/3] (default 1): "
if "%TORCH_CHOICE%"=="" set "TORCH_CHOICE=1"
if "%TORCH_CHOICE%"=="2" set "GPU_MODE=cuda"
if "%TORCH_CHOICE%"=="3" set "GPU_MODE=cpu"

echo.
echo Installing PyTorch (%GPU_MODE%)...
if /i "%GPU_MODE%"=="cuda" (
  pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu124
) else (
  pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
)
if %errorlevel% NEQ 0 (
  echo [ERROR] PyTorch installation failed.
  pause
  exit /b 1
)

echo.
echo Installing FastAPI server + Transformers + HuggingFace Hub + Chatterbox Multilingual...
pip install -r requirements.txt
pip install "transformers>=4.46.0" "huggingface-hub>=0.26.0" chatterbox-tts
if %errorlevel% NEQ 0 (
  echo [WARNING] Some model packages reported issues. Review output above; base server packages remain installed.
)

REM 5. Generate secure random SONANCE_CLONE_API_KEY in python-backend\.env if absent
if not exist ".env" (
  echo.
  echo Generating a cryptographically random local Bearer API key in python-backend\.env ...
  python -c "import secrets; k = secrets.token_urlsafe(32); open('.env', 'w', encoding='utf-8').write(f'SONANCE_CLONE_API_KEY=\"{k}\"\nHF_TOKEN=\"\"\nSONANCE_MAX_WORKERS=\"2\"\n'); print('Generated SONANCE_CLONE_API_KEY:', k)"
  echo.
  echo Copy the key printed above into Sonance Studio -> Engine Setup ^& Diagnostics -> Optional Bearer Token.
) else (
  echo.
  echo [OK] Found existing python-backend\.env ^(keeping existing SONANCE_CLONE_API_KEY and HF_TOKEN^).
)

REM 6. Download selected voice cloning model weights
echo.
echo Select voice cloning model weights to download now:
echo   [1] Chatterbox Multilingual ^(resemble-ai/chatterbox · MIT · 23 languages incl. Hindi/English · No HF token^)
echo   [2] AI4Bharat IndicF5 ^(ai4bharat/IndicF5 · MIT · 11 Indian languages · Requires HF_TOKEN^)
echo   [3] Download BOTH Chatterbox Multilingual + IndicF5
echo   [4] Skip download for now ^(weights download automatically on first generation^)
set /p MODEL_CHOICE="Enter choice [1/2/3/4] (default 1): "
if "%MODEL_CHOICE%"=="" set "MODEL_CHOICE=1"

if "%MODEL_CHOICE%"=="1" goto DOWNLOAD_CHATTERBOX
if "%MODEL_CHOICE%"=="2" goto DOWNLOAD_INDICF5
if "%MODEL_CHOICE%"=="3" goto DOWNLOAD_BOTH
goto FINISH_INSTALL

:DOWNLOAD_CHATTERBOX
echo.
echo Downloading Chatterbox Multilingual weights ^(device=%GPU_MODE%^)...
python -c "import torch; from chatterbox.mtl_tts import ChatterboxMultilingualTTS; dev='cuda' if ('%GPU_MODE%'=='cuda' and torch.cuda.is_available()) else 'cpu'; print('Loading Chatterbox on', dev); ChatterboxMultilingualTTS.from_pretrained(device=dev); print('Chatterbox Multilingual downloaded and verified!')"
goto FINISH_INSTALL

:DOWNLOAD_INDICF5
echo.
set /p USER_HF="Enter your Hugging Face Read Token (hf_...) or leave blank if already in .env: "
if not "%USER_HF%"=="" (
  python -c "from pathlib import Path; p=Path('.env'); lines=p.read_text(encoding='utf-8').splitlines() if p.exists() else []; out=[l for l in lines if not l.startswith('HF_TOKEN=')]; out.append('HF_TOKEN=\"%USER_HF%\"'); p.write_text('\n'.join(out)+'\n', encoding='utf-8')"
)
python -c "import os; from pathlib import Path; from transformers import AutoModel; [os.environ.setdefault(*l.split('=',1)) for l in Path('.env').read_text().splitlines() if '=' in l and not l.startswith('#')]; tok=os.environ.get('HF_TOKEN','').strip('\"\' '); assert tok, 'HF_TOKEN is required for IndicF5'; print('Downloading ai4bharat/IndicF5...'); AutoModel.from_pretrained('ai4bharat/IndicF5', trust_remote_code=True, token=tok); print('IndicF5 downloaded and verified!')"
goto FINISH_INSTALL

:DOWNLOAD_BOTH
echo.
echo Downloading Chatterbox Multilingual weights...
python -c "import torch; from chatterbox.mtl_tts import ChatterboxMultilingualTTS; dev='cuda' if ('%GPU_MODE%'=='cuda' and torch.cuda.is_available()) else 'cpu'; ChatterboxMultilingualTTS.from_pretrained(device=dev); print('Chatterbox Multilingual ready!')"
echo.
set /p USER_HF="Enter your Hugging Face Read Token (hf_...) for IndicF5 (or blank if in .env): "
if not "%USER_HF%"=="" (
  python -c "from pathlib import Path; p=Path('.env'); lines=p.read_text(encoding='utf-8').splitlines() if p.exists() else []; out=[l for l in lines if not l.startswith('HF_TOKEN=')]; out.append('HF_TOKEN=\"%USER_HF%\"'); p.write_text('\n'.join(out)+'\n', encoding='utf-8')"
)
python -c "import os; from pathlib import Path; from transformers import AutoModel; [os.environ.setdefault(*l.split('=',1)) for l in Path('.env').read_text().splitlines() if '=' in l and not l.startswith('#')]; tok=os.environ.get('HF_TOKEN','').strip('\"\' '); assert tok, 'HF_TOKEN missing - skipping IndicF5 pre-download'; AutoModel.from_pretrained('ai4bharat/IndicF5', trust_remote_code=True, token=tok); print('IndicF5 ready!')"

:FINISH_INSTALL
echo.
echo ============================================================================
echo  Installation complete!
echo  Start the local backend anytime by double-clicking: python-backend\start.bat
echo  Endpoint:     http://127.0.0.1:8000
echo  Health check: http://127.0.0.1:8000/health
echo ============================================================================
pause
