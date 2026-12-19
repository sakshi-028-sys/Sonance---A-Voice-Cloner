import base64
import os
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from audio_utils import decode_base64_to_mono_wav_bytes, ffmpeg_available, inspect_wav_metrics
from engines import EngineManager, detect_hardware


def _load_local_dotenv() -> None:
    env_path = Path(__file__).resolve().parent / ".env"
    if not env_path.is_file():
        return
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except Exception:
        pass


_load_local_dotenv()

APP_VERSION = "1.0.0"
MAX_WORKERS = max(1, min(4, int(os.environ.get("SONANCE_MAX_WORKERS", "2"))))
API_AUTH_TOKEN = os.environ.get("SONANCE_CLONE_API_KEY", "").strip()

app = FastAPI(
    title="Sonance Local Voice Cloning Inference Backend",
    version=APP_VERSION,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def private_network_access_middleware(request: Request, call_next: Any) -> Any:
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response

engine_manager = EngineManager()
executor = ThreadPoolExecutor(max_workers=MAX_WORKERS)
jobs_lock = threading.Lock()
jobs: Dict[str, Dict[str, Any]] = {}


def require_auth(authorization: Optional[str]) -> None:
    if not API_AUTH_TOKEN:
        return
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer authentication token.")
    token = authorization.split(" ", 1)[1].strip()
    if token != API_AUTH_TOKEN:
        raise HTTPException(status_code=403, detail="Invalid backend authentication token.")


class PreprocessRequest(BaseModel):
    media_base64: str = Field(..., min_length=16)
    mime_type: str = "audio/wav"
    target_sample_rate: int = 24000
    trim_start_sec: Optional[float] = None
    trim_end_sec: Optional[float] = None
    noise_reduce: bool = False


class CloneGenerateRequest(BaseModel):
    model_id: str = "chatterbox-multilingual"
    text: str = Field(..., min_length=1, max_length=6000)
    reference_wav_base64: str = Field(..., min_length=16)
    reference_mime_type: str = "audio/wav"
    reference_transcript: str = ""
    language: str = "auto"
    exaggeration: float = 0.5
    cfg_weight: float = 0.5
    sync: bool = True


def _run_clone_job(job_id: str, payload: CloneGenerateRequest) -> None:
    started = time.time()
    with jobs_lock:
        if jobs[job_id]["cancelled"]:
            jobs[job_id]["status"] = "cancelled"
            return
        jobs[job_id]["status"] = "running"

    def is_cancelled() -> bool:
        with jobs_lock:
            return bool(jobs[job_id]["cancelled"])

    try:
        ref_wav_bytes = decode_base64_to_mono_wav_bytes(
            payload.reference_wav_base64,
            payload.reference_mime_type,
            target_sample_rate=24000,
        )
        metrics = inspect_wav_metrics(ref_wav_bytes)
        if metrics.speech_duration_sec < 1.5:
            raise ValueError(
                f"Reference audio has insufficient clear speech ({metrics.speech_duration_sec:.1f}s detected; minimum 1.5s required)."
            )

        with tempfile.TemporaryDirectory(prefix="sonance_ref_") as tmpdir:
            ref_path = os.path.join(tmpdir, "reference.wav")
            with open(ref_path, "wb") as f:
                f.write(ref_wav_bytes)

            result = engine_manager.synthesize(
                model_id=payload.model_id,
                text=payload.text,
                ref_wav_path=ref_path,
                ref_text=payload.reference_transcript,
                language=payload.language,
                exaggeration=payload.exaggeration,
                cfg_weight=payload.cfg_weight,
                cancel_check=is_cancelled,
            )

        audio_b64 = base64.b64encode(result["wav_bytes"]).decode("ascii")
        duration_ms = int((time.time() - started) * 1000)

        with jobs_lock:
            jobs[job_id].update(
                {
                    "status": "completed",
                    "duration_ms": duration_ms,
                    "audio_base64": audio_b64,
                    "mime_type": "audio/wav",
                    "native_sample_rate": result["native_sample_rate"],
                    "model_version": result["model_version"],
                    "provider": result["provider"],
                }
            )
    except InterruptedError as exc:
        with jobs_lock:
            jobs[job_id].update(
                {
                    "status": "cancelled",
                    "error": str(exc),
                    "duration_ms": int((time.time() - started) * 1000),
                }
            )
    except Exception as exc:
        with jobs_lock:
            jobs[job_id].update(
                {
                    "status": "failed",
                    "error": str(exc),
                    "duration_ms": int((time.time() - started) * 1000),
                }
            )


@app.get("/health")
def health(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_auth(authorization)
    hw = detect_hardware()
    with jobs_lock:
        active_jobs = sum(1 for j in jobs.values() if j["status"] in ("queued", "running"))
    return {
        "ok": True,
        "status": "ok",
        "service": "sonance-local-clone-backend",
        "version": APP_VERSION,
        "auth_required": bool(API_AUTH_TOKEN),
        "hardware": hw,
        "ffmpeg_available": ffmpeg_available(),
        "concurrency": {
            "max_workers": MAX_WORKERS,
            "active_jobs": active_jobs,
            "total_jobs_tracked": len(jobs),
        },
        "models": engine_manager.catalog_metadata(),
        "quota_note": "Self-hosted local inference backend — no external API quotas; throughput bounded by local CPU/VRAM and concurrency.",
    }


@app.get("/models")
def list_models(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_auth(authorization)
    return {"models": engine_manager.catalog_metadata()}


@app.post("/audio/preprocess")
def preprocess_audio(
    req: PreprocessRequest,
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    require_auth(authorization)
    try:
        wav_bytes = decode_base64_to_mono_wav_bytes(
            req.media_base64,
            req.mime_type,
            target_sample_rate=req.target_sample_rate,
            trim_start_sec=req.trim_start_sec,
            trim_end_sec=req.trim_end_sec,
            noise_reduce=req.noise_reduce,
        )
        metrics = inspect_wav_metrics(wav_bytes)
        return {
            "wav_base64": base64.b64encode(wav_bytes).decode("ascii"),
            "mime_type": "audio/wav",
            "metrics": {
                "duration_sec": metrics.duration_sec,
                "speech_duration_sec": metrics.speech_duration_sec,
                "sample_rate": metrics.sample_rate,
                "snr_db": metrics.snr_db,
                "clipping_ratio": metrics.clipping_ratio,
                "warnings": metrics.warnings,
            },
        }
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/clone/generate")
def clone_generate(
    req: CloneGenerateRequest,
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    require_auth(authorization)
    job_id = f"job-{uuid.uuid4().hex[:10]}"
    request_id = f"loc-{uuid.uuid4().hex[:8]}"

    with jobs_lock:
        if len(jobs) > 100:
            oldest = list(jobs.keys())[:-60]
            for k in oldest:
                jobs.pop(k, None)
        jobs[job_id] = {
            "job_id": job_id,
            "request_id": request_id,
            "model_id": req.model_id,
            "status": "queued",
            "cancelled": False,
            "created_at": time.time(),
        }

    future = executor.submit(_run_clone_job, job_id, req)
    if req.sync:
        future.result()
        with jobs_lock:
            job = dict(jobs[job_id])
        if job["status"] == "failed":
            raise HTTPException(
                status_code=424,
                detail={
                    "error": job.get("error", "Local cloning inference failed."),
                    "request_id": request_id,
                    "job_id": job_id,
                    "model_id": req.model_id,
                },
            )
        if job["status"] == "cancelled":
            raise HTTPException(
                status_code=499,
                detail={"error": "Job cancelled.", "request_id": request_id, "job_id": job_id},
            )
        return job

    return {"job_id": job_id, "request_id": request_id, "status": "queued"}


@app.get("/clone/jobs/{job_id}")
def get_job_status(
    job_id: str,
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    require_auth(authorization)
    with jobs_lock:
        if job_id not in jobs:
            raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found.")
        return dict(jobs[job_id])


@app.post("/clone/jobs/{job_id}/cancel")
def cancel_job(
    job_id: str,
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    require_auth(authorization)
    with jobs_lock:
        if job_id not in jobs:
            raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found.")
        jobs[job_id]["cancelled"] = True
        if jobs[job_id]["status"] == "queued":
            jobs[job_id]["status"] = "cancelled"
        return {"job_id": job_id, "status": jobs[job_id]["status"], "cancelled": True}
