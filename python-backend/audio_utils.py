import base64
import io
import math
import os
import shutil
import subprocess
import tempfile
import wave
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple


def ffmpeg_available() -> bool:
    return shutil.which("ffmpeg") is not None


def decode_base64_to_mono_wav_bytes(
    media_base64: str,
    mime_type: str = "audio/wav",
    target_sample_rate: int = 24000,
    trim_start_sec: Optional[float] = None,
    trim_end_sec: Optional[float] = None,
    noise_reduce: bool = False,
) -> bytes:
    """
    Converts incoming audio/video base64 (MP3/MP4/WAV/M4A/WEBM) into 16-bit PCM mono WAV
    using ffmpeg when available, or pure Python wave fallback for uncompressed WAV inputs.
    """
    raw_bytes = base64.b64decode(media_base64)
    if not raw_bytes:
        raise ValueError("Empty media payload.")

    if ffmpeg_available():
        ext = ".mp4" if "mp4" in mime_type else ".mp3" if "mpeg" in mime_type else ".wav"
        with tempfile.TemporaryDirectory(prefix="sonance_dec_") as tmp:
            in_path = os.path.join(tmp, f"input{ext}")
            out_path = os.path.join(tmp, "out.wav")
            with open(in_path, "wb") as f:
                f.write(raw_bytes)

            cmd: List[str] = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", in_path]
            if trim_start_sec is not None and trim_start_sec > 0:
                cmd += ["-ss", f"{trim_start_sec:.3f}"]
            if trim_end_sec is not None and trim_end_sec > (trim_start_sec or 0):
                dur = trim_end_sec - (trim_start_sec or 0)
                cmd += ["-t", f"{dur:.3f}"]

            filters: List[str] = []
            if noise_reduce:
                filters.append("highpass=f=85,lowpass=f=10800,afftdn=nf=-25")
            filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
            if filters:
                cmd += ["-af", ",".join(filters)]

            cmd += ["-vn", "-ac", "1", "-ar", str(target_sample_rate), "-sample_fmt", "s16", out_path]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            if proc.returncode != 0 or not os.path.exists(out_path):
                raise RuntimeError(f"ffmpeg failed to decode reference media: {proc.stderr.strip()[:220]}")
            with open(out_path, "rb") as f:
                return f.read()

    # Fallback: try reading standard RIFF/WAV bytes directly in stdlib wave
    try:
        with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
            n_channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            framerate = wf.getframerate()
            frames = wf.readframes(wf.getnframes())
        if sampwidth != 2:
            raise ValueError("Only 16-bit WAV supported when ffmpeg is not installed.")
        import struct

        samples = list(struct.unpack(f"<{len(frames) // 2}h", frames))
        if n_channels > 1:
            mono = [
                int(sum(samples[i : i + n_channels]) / n_channels)
                for i in range(0, len(samples), n_channels)
            ]
        else:
            mono = samples

        start_idx = int((trim_start_sec or 0) * framerate)
        end_idx = int(trim_end_sec * framerate) if trim_end_sec else len(mono)
        mono = mono[max(0, start_idx) : min(len(mono), end_idx)]

        # Simple linear resample if needed
        if framerate != target_sample_rate and len(mono) > 1:
            ratio = target_sample_rate / float(framerate)
            new_len = max(1, int(len(mono) * ratio))
            resampled = []
            for i in range(new_len):
                pos = i / ratio
                idx0 = min(len(mono) - 1, int(pos))
                idx1 = min(len(mono) - 1, idx0 + 1)
                frac = pos - idx0
                resampled.append(int(mono[idx0] * (1.0 - frac) + mono[idx1] * frac))
            mono = resampled

        out_buf = io.BytesIO()
        with wave.open(out_buf, "wb") as out_wf:
            out_wf.setnchannels(1)
            out_wf.setsampwidth(2)
            out_wf.setframerate(target_sample_rate)
            out_wf.writeframes(struct.pack(f"<{len(mono)}h", *mono))
        return out_buf.getvalue()
    except Exception as exc:
        raise RuntimeError(
            "Install ffmpeg on host to extract audio from MP3/MP4/M4A files."
        ) from exc


@dataclass
class WavMetrics:
    duration_sec: float
    speech_duration_sec: float
    sample_rate: int
    snr_db: float
    clipping_ratio: float
    warnings: List[str]


def inspect_wav_metrics(wav_bytes: bytes) -> WavMetrics:
    import struct

    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        sr = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    samples = [s / 32768.0 for s in struct.unpack(f"<{len(raw) // 2}h", raw)]
    duration_sec = round(len(samples) / float(max(1, sr)), 2)
    clipped = sum(1 for s in samples if abs(s) >= 0.992)
    clipping_ratio = round(clipped / float(max(1, len(samples))), 4)

    frame_len = max(128, int(sr * 0.03))
    frame_rms = []
    for i in range(0, len(samples), frame_len):
        chunk = samples[i : i + frame_len]
        rms = math.sqrt(sum(c * c for c in chunk) / float(max(1, len(chunk))))
        frame_rms.append(rms)

    sorted_rms = sorted(frame_rms) if frame_rms else [0.001]
    noise_floor = max(1e-4, sorted_rms[min(len(sorted_rms) - 1, int(len(sorted_rms) * 0.15))])
    peak_rms = sorted_rms[min(len(sorted_rms) - 1, int(len(sorted_rms) * 0.92))]
    vad_thresh = max(0.014, noise_floor * 2.8, peak_rms * 0.18)

    active = [r for r in frame_rms if r >= vad_thresh]
    speech_duration_sec = round(len(active) * (frame_len / float(max(1, sr))), 2)
    mean_speech_rms = sum(active) / float(len(active)) if active else peak_rms
    snr_db = round(min(55.0, max(0.0, 20.0 * math.log10(max(1e-4, mean_speech_rms) / noise_floor))), 1)

    warnings: List[str] = []
    if speech_duration_sec < 1.5:
        warnings.append(f"Insufficient detected speech ({speech_duration_sec:.1f}s < 1.5s minimum).")
    if clipping_ratio > 0.015:
        warnings.append(f"Clipping detected ({clipping_ratio * 100:.1f}% samples at 0 dBFS).")
    if snr_db < 14.0:
        warnings.append(f"Low SNR ({snr_db:.1f} dB). Background noise may carry into output.")

    return WavMetrics(
        duration_sec=duration_sec,
        speech_duration_sec=speech_duration_sec,
        sample_rate=sr,
        snr_db=snr_db,
        clipping_ratio=clipping_ratio,
        warnings=warnings,
    )
