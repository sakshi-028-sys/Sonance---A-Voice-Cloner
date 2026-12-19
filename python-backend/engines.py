import importlib.util
import io
import os
import threading
import wave
from typing import Any, Callable, Dict, List, Optional


def detect_hardware() -> Dict[str, Any]:
    device = "cpu"
    gpu_name: Optional[str] = None
    vram_gb: Optional[float] = None
    torch_installed = importlib.util.find_spec("torch") is not None

    if torch_installed:
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                device = "cuda"
                gpu_name = torch.cuda.get_device_name(0)
                props = torch.cuda.get_device_properties(0)
                vram_gb = round(props.total_memory / (1024**3), 2)
            elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
                device = "mps"
                gpu_name = "Apple Silicon MPS"
        except Exception:
            device = "cpu"

    return {
        "device": device,
        "gpu_name": gpu_name,
        "vram_gb": vram_gb,
        "cpu_count": os.cpu_count() or 2,
        "torch_installed": torch_installed,
    }


def _numpy_to_wav_bytes(samples: Any, sample_rate: int) -> bytes:
    import numpy as np  # type: ignore

    arr = np.asarray(samples, dtype=np.float32).squeeze()
    if arr.ndim > 1:
        arr = np.mean(arr, axis=-1)
    peak = float(np.max(np.abs(arr))) if arr.size > 0 else 0.0
    if peak > 0.96:
        arr = (arr / peak) * 0.94
    pcm = np.clip(arr * 32767.0, -32768, 32767).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


class EngineManager:
    """
    Lazy-loaded, thread-safe registry for open-source zero-shot voice cloning engines:
      1) chatterbox-multilingual (resemble-ai/chatterbox) — MIT, 23 languages incl. hi/en, 24kHz.
         NOTE: Resemble AI repository is archived / unmaintained.
      2) indicf5 (ai4bharat/IndicF5) — MIT, gated Hugging Face repo (requires HF_TOKEN),
         11 Indian languages incl. Hindi, requires BOTH ref_audio_path and verbatim ref_text.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._models: Dict[str, Any] = {}

    def catalog_metadata(self) -> List[Dict[str, Any]]:
        has_chatterbox = importlib.util.find_spec("chatterbox") is not None
        has_transformers = importlib.util.find_spec("transformers") is not None
        has_hf_token = bool(os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN"))
        hw = detect_hardware()

        chatterbox_missing = None if has_chatterbox else "Run install_windows.bat (or pip install chatterbox-tts torch torchaudio)"
        if not has_transformers:
            indic_missing: Optional[str] = "Run install_windows.bat (or pip install transformers huggingface-hub torch torchaudio)"
        elif not has_hf_token:
            indic_missing = "Set HF_TOKEN in python-backend/.env after accepting terms at huggingface.co/ai4bharat/IndicF5"
        else:
            indic_missing = None

        return [
            {
                "id": "chatterbox-multilingual",
                "name": "Chatterbox Multilingual (Zero-Shot)",
                "provider": "resemble-ai/chatterbox",
                "license": "MIT (Commercial-safe; see NOTICE)",
                "maintenance_status": "Archived / unmaintained upstream by Resemble AI",
                "package_installed": has_chatterbox,
                "available": has_chatterbox,
                "missing_reason": chatterbox_missing,
                "loaded_in_memory": "chatterbox-multilingual" in self._models,
                "requires_ref_transcript": False,
                "requires_hf_token": False,
                "hf_token_configured": True,
                "native_sample_rate": 24000,
                "languages": ["en", "hi", "es", "fr", "de", "ar", "ja", "ko", "zh", "pt", "it", "ru"],
                "hardware_note": f"Active runtime device: {hw['device']}. CUDA GPU strongly recommended for fast generation; CPU supported.",
                "install_hint": "pip install chatterbox-tts torch torchaudio",
            },
            {
                "id": "indicf5",
                "name": "AI4Bharat IndicF5",
                "provider": "ai4bharat/IndicF5",
                "license": "MIT (Gated Hugging Face access — accept terms on HF)",
                "maintenance_status": "Actively maintained research release (AI4Bharat)",
                "package_installed": has_transformers,
                "available": bool(has_transformers and has_hf_token),
                "missing_reason": indic_missing,
                "loaded_in_memory": "indicf5" in self._models,
                "requires_ref_transcript": True,
                "requires_hf_token": True,
                "hf_token_configured": has_hf_token,
                "native_sample_rate": 24000,
                "languages": ["hi", "bn", "ta", "te", "mr", "kn", "ml", "gu", "pa", "or", "as"],
                "hardware_note": (
                    f"Active runtime device: {hw['device']}. Requires HF_TOKEN + verbatim ref_text. "
                    "Primarily 11 Indian languages; heavy English code-mixing may vary."
                ),
                "install_hint": "Accept gated model terms at huggingface.co/ai4bharat/IndicF5 and export HF_TOKEN=hf_...",
            },
        ]

    def _get_chatterbox(self) -> Any:
        with self._lock:
            if "chatterbox-multilingual" in self._models:
                return self._models["chatterbox-multilingual"]
            if importlib.util.find_spec("chatterbox") is None:
                raise RuntimeError(
                    "Chatterbox package is not installed on the inference backend. "
                    "Run `pip install chatterbox-tts` inside python-backend/.venv and restart start.sh/start.bat."
                )
            hw = detect_hardware()
            from chatterbox.mtl_tts import ChatterboxMultilingualTTS  # type: ignore

            model = ChatterboxMultilingualTTS.from_pretrained(device=hw["device"])
            self._models["chatterbox-multilingual"] = model
            return model

    def _get_indicf5(self) -> Any:
        with self._lock:
            if "indicf5" in self._models:
                return self._models["indicf5"]
            if importlib.util.find_spec("transformers") is None:
                raise RuntimeError(
                    "Transformers package is not installed on the inference backend. "
                    "Run `pip install -r requirements.txt` inside python-backend/.venv."
                )
            hf_token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN")
            if not hf_token:
                raise RuntimeError(
                    "AI4Bharat IndicF5 is a gated Hugging Face model requiring HF_TOKEN. "
                    "Accept the terms at https://huggingface.co/ai4bharat/IndicF5 and set HF_TOKEN in environment variables."
                )
            from transformers import AutoModel  # type: ignore

            hw = detect_hardware()
            model = AutoModel.from_pretrained(
                "ai4bharat/IndicF5",
                trust_remote_code=True,
                token=hf_token,
            )
            if hw["device"] == "cuda" and hasattr(model, "to"):
                model = model.to("cuda")
            self._models["indicf5"] = model
            return model

    def synthesize(
        self,
        model_id: str,
        text: str,
        ref_wav_path: str,
        ref_text: str = "",
        language: str = "hi",
        exaggeration: float = 0.5,
        cfg_weight: float = 0.5,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        if cancel_check and cancel_check():
            raise InterruptedError("Generation cancelled before inference started.")

        norm_lang = "hi" if language in ("hi", "hi-in", "hinglish", "auto") else "en" if language.startswith("en") else language

        if model_id == "indicf5":
            if not ref_text or not ref_text.strip():
                raise ValueError(
                    "AI4Bharat IndicF5 requires the exact verbatim transcript (ref_text) of the reference audio. "
                    "Enter or extract the reference transcript before generating."
                )
            model = self._get_indicf5()
            if cancel_check and cancel_check():
                raise InterruptedError("Generation cancelled during model load.")
            audio = model(
                text.strip(),
                ref_audio_path=ref_wav_path,
                ref_text=ref_text.strip(),
            )
            if hasattr(audio, "dtype") and str(audio.dtype) == "int16":
                import numpy as np  # type: ignore

                audio = audio.astype(np.float32) / 32768.0
            wav_bytes = _numpy_to_wav_bytes(audio, 24000)
            return {
                "wav_bytes": wav_bytes,
                "native_sample_rate": 24000,
                "model_version": "ai4bharat/IndicF5 (MIT · 24 kHz)",
                "provider": "AI4Bharat (Self-Hosted Local)",
            }

        if model_id == "chatterbox-multilingual":
            model = self._get_chatterbox()
            if cancel_check and cancel_check():
                raise InterruptedError("Generation cancelled during model load.")
            wav_tensor = model.generate(
                text.strip(),
                language_id=norm_lang,
                audio_prompt_path=ref_wav_path,
                exaggeration=max(0.1, min(1.0, float(exaggeration))),
                cfg_weight=max(0.1, min(1.0, float(cfg_weight))),
            )
            if hasattr(wav_tensor, "detach"):
                audio_np = wav_tensor.detach().cpu().numpy()
            else:
                audio_np = wav_tensor
            sr = getattr(model, "sr", 24000) or 24000
            wav_bytes = _numpy_to_wav_bytes(audio_np, int(sr))
            return {
                "wav_bytes": wav_bytes,
                "native_sample_rate": int(sr),
                "model_version": "resemble-ai/chatterbox-multilingual (MIT · Archived · 24 kHz)",
                "provider": "Chatterbox Multilingual (Self-Hosted Local)",
            }

        raise ValueError(f"Unsupported local cloning model '{model_id}'.")
