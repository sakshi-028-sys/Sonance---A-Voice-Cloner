# Sonance Local Python Voice Cloning Inference Backend

Self-hosted FastAPI inference server for genuine reference-conditioned voice cloning without per-generation API charges or daily character quotas.

## Supported Models & Licensing Matrix

| Model ID | Upstream Repository | License | Commercial Use | Reference Conditioning | Required Inputs | Maintenance Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `chatterbox-multilingual` | `resemble-ai/chatterbox` | MIT License | Permitted (retain MIT notice) | Zero-shot audio prompt (`audio_prompt_path`) | Reference WAV/MP3/MP4 | **Archived / unmaintained** by Resemble AI |
| `indicf5` | `ai4bharat/IndicF5` | MIT License (Gated Hugging Face) | Permitted per MIT (accept HF terms first) | Audio + verbatim transcript conditioning | Reference WAV + exact `ref_text` + `HF_TOKEN` | Maintained research release |

## Language & Script Disclosure

- **Chatterbox Multilingual**: Supports 23+ languages including Hindi (`hi`) and English (`en`) at **24 kHz native** output. Hinglish mixed scripts generally work best when Devanagari is used for pure Hindi words or clean phonetic English spelling is verified.
- **AI4Bharat IndicF5**: Supports 11 Indian languages (Assamese, Bengali, Gujarati, Hindi, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil, Telugu) at **24 kHz native** output. Does not ship a full standalone English lexicon—heavy English code-switching inside Hinglish sentences should be auditioned carefully and never assumes equal accuracy across all accents.

## Hardware Requirements

- **Recommended GPU**: NVIDIA GPU with 8 GB+ VRAM (RTX 3060/3070/4060+ with CUDA 12.1+) — typical 5–15 second synthesis in 1.5–4 seconds.
- **CPU-only mode**: Supported automatically, ~20–90 seconds per clip depending on CPU cores and text length.
- **Concurrency**: Bounded by `SONANCE_MAX_WORKERS` (default `2`) to prevent memory/VRAM exhaustion.

## Installation (Windows & Ubuntu)

1. Install **Python 3.10 or 3.11** and **FFmpeg** (`sudo apt install ffmpeg` on Ubuntu, or `winget install Gyan.FFmpeg` on Windows).
2. Run `./start.sh` (Ubuntu/macOS) or `start.bat` (Windows).
3. Install PyTorch + model inference libraries inside `python-backend/.venv`:
   ```bash
   # Activate venv first: source .venv/bin/activate (or .venv\Scripts\activate on Windows)
   pip install torch torchaudio transformers huggingface-hub chatterbox-tts
   ```
4. If using **IndicF5**, accept the gated repository terms at `https://huggingface.co/ai4bharat/IndicF5` and set:
   ```bash
   export HF_TOKEN="hf_your_read_token"
   ```
5. Optional remote security token (if exposing backend over HTTPS tunnel or cloud GPU):
   ```bash
   export SONANCE_CLONE_API_KEY="your-strong-random-token"
   ```
   Then configure the backend URL and token in **Sonance Studio -> Voice Studio -> Engine Setup & Diagnostics**.
