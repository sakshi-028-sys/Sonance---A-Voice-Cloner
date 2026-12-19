#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -d ".venv" ]; then
  echo "Creating Python virtual environment (.venv)..."
  python3 -m venv .venv
fi

source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt

echo "Starting Sonance Local Voice Cloning Backend on http://127.0.0.1:8000"
exec uvicorn app:app --host 127.0.0.1 --port 8000
