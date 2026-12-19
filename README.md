# Sonance Studio — Browser-Native Voice Cloning & Audio Production Suite

Sonance Studio is a publicly accessible browser-based zero-shot voice cloning, Hindi/Hinglish screenplay narration, interactive waveform, procedural background music synthesis, and multi-track studio mixing application built with React 19, TypeScript, Vite, Tailwind CSS, WebGPU, and ONNX Runtime Web.

---

## Primary Architecture: 100% Browser-Native Voice Cloning (Zero Server Install)

Visitors on Netlify or local dev can open **Voice Studio → True Voice Clone (Browser AI)**, upload or record an authorized voice sample, and generate speech directly inside their browser with **no Python, FFmpeg, CUDA, PyTorch, `HF_TOKEN`, or backend server setup required**:

1. **Multilingual WebGPU Model (`browser-chatterbox-multilingual`)**
   - **Upstream**: `onnx-community/chatterbox-multilingual-ONNX` (MIT License — commercial-safe).
   - **Size**: `~1.56 GB` (automatically downloaded once on first use and persisted in the browser Cache API `sonance-browser-clone-v1` for offline synthesis).
   - **Languages**: 23 languages including native **Hindi (`hi`)**, **English (`en`)**, and mixed-script **Hinglish** (`vocab_size = 2,454` with `0 [UNK]` tokens via Sonance's patched boundary wrapping `[6563, 255, ...ids, 0, 6561, 6561]`).
   - **Hardware**: Recommended for **WebGPU** browsers with `>= 6 GB` RAM (`onnxruntime-web` WebGPU/WASM worker).

2. **Lightweight CPU/WASM Universal Models (Offline Ready)**
   - **Pocket TTS Hindi ONNX (`browser-pocket-hindi`)**: `prasadvittaldev/pocket-tts-hindi-onnx-int4` (`~107 MB`, `CC-BY-4.0` Kyutai + AI4Bharat IndicVoices attribution + MIT exporter). Runs smoothly on standard CPUs via single-threaded SIMD WASM (`~4k` Devanagari SentencePiece tokens).
   - **Pocket TTS English ONNX (`browser-pocket-english`)**: `KevinAHM/pocket-tts-onnx` `english_2026-04` (`~140 MB`, `CC-BY-4.0` Kyutai + MIT exporter). Runs on standard CPUs for English and cross-lingual speaker transfer.

3. **Real Neural Speaker Verification (`WeSpeaker ResNet34-LM`)**
   - **Model**: `onnx-community/wespeaker-voxceleb-resnet34-LM` (`~6.7 MB INT8`, `CC-BY-4.0`).
   - Computes real 256-dim speaker embedding cosine similarity (`cos_sim`) paired with 8-band spectral DFT, F0 pitch Hz, cadence, and SNR acoustics — **never** displays fabricated similarity scores.

4. **Resumable Multi-Block & Unlimited Local Execution**
   - No daily generation quotas, character credits, or paid per-generation API calls in browser cloning mode.
   - Supports background Web Worker synthesis, live byte/percent progress, instant **AbortController** cancellation, **Resume Pending Blocks**, **Speaker Identity Lock** (never silently switches to `Fola`, `Puck`, `Fenrir`, or `Kore`), and optional **Expert Python Server** mode in *Engine Setup & Diagnostics*.

---

## Verified Test Metrics (Live ONNX Execution Results)

Evaluated via `npx tsx` directly executing `src/utils/browserCloneEngine.ts`:

| Test Case | Model Executed | Output Dur. | Same-Speaker WeSpeaker Cosine | Cross-Speaker WeSpeaker Cosine |
| :--- | :--- | :---: | :---: | :---: |
| Hindi Female Ref → Devanagari Hindi | `browser-pocket-hindi` (`INT4` · WASM) | `12.0s` | **78.4%** | `20.2%` (vs Male Ref) |
| Hindi Male Ref → Devanagari Hindi | `browser-pocket-hindi` (`INT4` · WASM) | `14.64s` | **82.3%** | `21.1%` (vs Female Ref) |
| English Ref → English | `browser-pocket-english` (`INT8` · WASM) | `5.6s` | **49.1%** | `7.8%` (vs Hindi Male) |
| Hindi Male Ref → English (Cross-Lingual) | `browser-pocket-english` (`INT8` · WASM) | `4.56s` | **81.1%** | `0.0%` (vs English Ref) |
| Hindi / English / Hinglish Prompt Tokens | Chatterbox Multilingual Tokenizer | — | `0 [UNK]` tokens (59 / 46 / 52 IDs) | — |

---

## Setup & Netlify Deployment

### Local Development
```bash
npm install
cp .env.example .env
npm run dev
```
Open `http://localhost:3000`. All `onnxruntime-web` `.wasm`/`.mjs` binaries are served automatically under `/ort-wasm/` in dev and bundled into `dist/ort-wasm/` during `npm run build` with `base: './'` (safe for both Netlify and GitHub Pages).

### Deploying on Netlify (Zero Mandatory Cloning Environment Vars)
1. Connect repository to Netlify (`netlify.toml` runs `npm run build` and deploys `dist/` + serverless helpers).
2. No `LOCAL_CLONE_BACKEND_URL`, `LOCAL_CLONE_API_KEY`, `ALLOW_LOCAL_PYTHON_PROXY`, or `HF_TOKEN` is required for public browser voice cloning.
3. Optional: Set `GEMINI_API_KEY` only if you also want cloud preset TTS or Gemini reference transcription.

### Optional Expert Mode: Self-Hosted Python Backend (`python-backend/`)
For users wanting PyTorch GPU execution (`AI4Bharat IndicF5` or Python `Chatterbox Multilingual`), scripts in `python-backend/` (`install_windows.bat`, `start.bat`, `start.sh`, `app.py`) remain preserved and selectable under **Engine Setup & Diagnostics → Optional Expert Mode**.

---

## Model & Library Licensing Matrix

| Component | Upstream | License | Commercial Use |
| :--- | :--- | :--- | :--- |
| **Chatterbox Multilingual ONNX** | `onnx-community/chatterbox-multilingual-ONNX` | MIT License | Permitted (retain MIT notice) |
| **Pocket TTS Hindi ONNX** | `prasadvittaldev/pocket-tts-hindi-onnx-int4` | CC-BY-4.0 + MIT Exporter | Permitted with attribution (Kyutai, IndicVoices, saryps-labs) |
| **Pocket TTS English ONNX** | `KevinAHM/pocket-tts-onnx` | CC-BY-4.0 + MIT Exporter | Permitted with attribution (Kyutai) |
| **WeSpeaker ResNet34-LM** | `onnx-community/wespeaker-voxceleb-resnet34-LM` | CC-BY-4.0 | Permitted with attribution (WeSpeaker) |
| **LAME MP3 Encoder** | `@breezystack/lamejs` | LGPL-3.0 | Permitted under LGPL terms |

> **Consent Notice**: Only clone voices you own or have written commercial authorization to replicate.
