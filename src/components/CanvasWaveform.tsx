import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Pause, Play, ZoomIn, ZoomOut } from "lucide-react";
import {
  dataUrlToObjectUrl,
  decodeAudioDataUrl,
  extractWaveformEnvelope,
  type WaveformEnvelope,
} from "../utils/audioMixer";
import { getAudioDataUrl } from "../utils/audioStorage";

export function formatPreciseTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00.0";
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${mins}:${whole.toString().padStart(2, "0")}.${tenths}`;
}

function buildFallbackEnvelope(bars = 160): WaveformEnvelope {
  const peaks: number[] = [];
  const rms: number[] = [];
  const speechActive: boolean[] = [];
  for (let i = 0; i < bars; i++) {
    const p = Math.min(
      0.92,
      Math.max(0.1, 0.28 + 0.45 * Math.abs(Math.sin(i * 0.23)) * Math.cos(i * 0.07 + 0.4))
    );
    peaks.push(p);
    rms.push(p * 0.62);
    speechActive.push(p > 0.35);
  }
  return { peaks, rms, speechActive };
}

export interface CanvasWaveformProps {
  /** Provide audioDataUrl directly OR libraryItemId to load cached audio from IndexedDB */
  audioDataUrl?: string;
  libraryItemId?: string;
  /** Controlled mode: pass external playback state & seek handler (used inside WaveformPlayer) */
  controlled?: {
    duration: number;
    currentTime: number;
    isPlaying: boolean;
    onSeek: (timeSec: number) => void;
    onTogglePlay?: () => void;
    envelope?: WaveformEnvelope | null;
  };
  title?: string;
  subtitle?: string;
  accentColor?: "dark" | "orange";
  height?: number;
  bars?: number;
  showTransport?: boolean;
  showZoom?: boolean;
  /** Visual amplitude scale (e.g. Track 01 / Track 02 gain slider) */
  gainScale?: number;
  /** Optional fade-in / fade-out envelope overlay in seconds */
  fadeInSec?: number;
  fadeOutSec?: number;
  /** Optional start offset marker in seconds (e.g. Track 02 musicOffsetSec) */
  offsetSec?: number;
  onOffsetChange?: (nextOffsetSec: number) => void;
  /** Optional compact styling without outer border card */
  bare?: boolean;
  emptyLabel?: string;
}

export function CanvasWaveform({
  audioDataUrl,
  libraryItemId,
  controlled,
  title,
  subtitle,
  accentColor = "dark",
  height = 76,
  bars = 180,
  showTransport = true,
  showZoom = true,
  gainScale = 1,
  fadeInSec = 0,
  fadeOutSec = 0,
  offsetSec,
  onOffsetChange,
  bare = false,
  emptyLabel = "Load an audio track to inspect its interactive waveform.",
}: CanvasWaveformProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [resolvedDataUrl, setResolvedDataUrl] = useState<string>(audioDataUrl || "");
  const [playbackUrl, setPlaybackUrl] = useState<string>("");
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);

  const [internalEnvelope, setInternalEnvelope] = useState<WaveformEnvelope | null>(null);
  const [internalDuration, setInternalDuration] = useState(0);
  const [internalTime, setInternalTime] = useState(0);
  const [internalPlaying, setInternalPlaying] = useState(false);

  const [zoom, setZoom] = useState<1 | 2 | 4>(1);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 600,
    height,
  });

  // Resolve audioDataUrl from libraryItemId when standalone
  useEffect(() => {
    if (controlled) return;
    let cancelled = false;
    if (audioDataUrl) {
      setResolvedDataUrl(audioDataUrl);
      return;
    }
    if (!libraryItemId) {
      setResolvedDataUrl("");
      setInternalEnvelope(null);
      setInternalDuration(0);
      setInternalTime(0);
      setInternalPlaying(false);
      return;
    }
    setIsLoadingAudio(true);
    getAudioDataUrl(libraryItemId)
      .then((url) => {
        if (!cancelled) {
          setResolvedDataUrl(url || "");
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingAudio(false);
      });
    return () => {
      cancelled = true;
    };
  }, [audioDataUrl, libraryItemId, controlled]);

  // Build ObjectURL + decode waveform envelope in standalone mode
  useEffect(() => {
    if (controlled) return;
    let cancelled = false;
    let objUrl = "";
    setInternalPlaying(false);
    setInternalTime(0);

    if (!resolvedDataUrl) {
      setPlaybackUrl("");
      setInternalEnvelope(null);
      setInternalDuration(0);
      return;
    }

    const syncObj = dataUrlToObjectUrl(resolvedDataUrl);
    if (syncObj) {
      objUrl = syncObj;
      setPlaybackUrl(syncObj);
    } else {
      setPlaybackUrl(resolvedDataUrl);
    }

    setIsLoadingAudio(true);
    decodeAudioDataUrl(resolvedDataUrl)
      .then((buf) => {
        if (cancelled) return;
        setInternalDuration(buf.duration);
        setInternalEnvelope(extractWaveformEnvelope(buf, bars));
      })
      .catch(() => {
        if (!cancelled) {
          setInternalEnvelope(buildFallbackEnvelope(bars));
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingAudio(false);
      });

    return () => {
      cancelled = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [resolvedDataUrl, bars, controlled]);

  const activeDuration = controlled ? controlled.duration : internalDuration;
  const activeTime = controlled ? controlled.currentTime : internalTime;
  const activePlaying = controlled ? controlled.isPlaying : internalPlaying;
  const activeEnvelope = useMemo(
    () =>
      (controlled ? controlled.envelope : internalEnvelope) || buildFallbackEnvelope(bars),
    [controlled, internalEnvelope, bars]
  );

  // Smooth rAF progress while audio is playing in standalone mode
  useEffect(() => {
    if (controlled || !activePlaying) return;
    let rafId = 0;
    const tick = () => {
      if (audioRef.current) {
        setInternalTime(audioRef.current.currentTime);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [controlled, activePlaying]);

  // Observe canvas container size cleanly
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        setCanvasSize({ width: Math.floor(rect.width), height });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [height]);

  // Compute zoomed visible time window [viewStart, viewEnd]
  const viewWindow = useMemo(() => {
    const dur = Math.max(0.01, activeDuration || 1);
    if (zoom === 1) return { start: 0, end: dur };
    const span = dur / zoom;
    const half = span / 2;
    let start = activeTime - half;
    if (start < 0) start = 0;
    if (start + span > dur) start = Math.max(0, dur - span);
    return { start, end: Math.min(dur, start + span) };
  }, [zoom, activeDuration, activeTime]);

  const xToTime = (clientX: number): number => {
    const canvas = canvasRef.current;
    if (!canvas || activeDuration <= 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return viewWindow.start + ratio * (viewWindow.end - viewWindow.start);
  };

  const commitSeek = (nextSec: number) => {
    const clamped = Math.min(Math.max(0, nextSec), activeDuration || 0);
    if (controlled) {
      controlled.onSeek(clamped);
    } else {
      if (audioRef.current) {
        audioRef.current.currentTime = clamped;
      }
      setInternalTime(clamped);
    }
  };

  const togglePlay = () => {
    if (controlled) {
      controlled.onTogglePlay?.();
      return;
    }
    const audio = audioRef.current;
    if (!audio || !playbackUrl) return;
    if (internalPlaying) {
      audio.pause();
      setInternalPlaying(false);
    } else {
      audio
        .play()
        .then(() => setInternalPlaying(true))
        .catch(() => setInternalPlaying(false));
    }
  };

  // Render HiDPI canvas waveform
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const w = canvasSize.width;
    const h = canvasSize.height;
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.clearRect(0, 0, w, h);

    const midY = h / 2;
    const dur = Math.max(0.01, activeDuration || 1);
    const span = Math.max(0.01, viewWindow.end - viewWindow.start);

    // Subtle background horizontal center rule & quarter grid lines
    ctx.strokeStyle = "#e4e4e7";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // Subtle vertical beat/time grid lines
    const gridSteps = 8;
    ctx.strokeStyle = "rgba(228, 228, 231, 0.55)";
    for (let g = 1; g < gridSteps; g++) {
      const gx = Math.round((g / gridSteps) * w) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, 4);
      ctx.lineTo(gx, h - 4);
      ctx.stroke();
    }

    const totalPeaks = activeEnvelope.peaks.length;
    const startIdx = Math.max(0, Math.floor((viewWindow.start / dur) * totalPeaks));
    const endIdx = Math.min(totalPeaks, Math.ceil((viewWindow.end / dur) * totalPeaks));
    const visibleCount = Math.max(1, endIdx - startIdx);

    const slotW = w / visibleCount;
    const barW = Math.max(1.5, Math.min(4.5, slotW * 0.68));
    const ampFactor = Math.min(1.25, Math.max(0.12, gainScale));

    const playedActiveColor = accentColor === "orange" ? "#ea580c" : "#09090b";
    const playedRmsColor = accentColor === "orange" ? "#c2410c" : "#27272a";
    const unplayedColor = "#d4d4d8";
    const unplayedRmsColor = "#a1a1aa";

    // Draw mirrored bars (peak + denser RMS inner core)
    for (let i = 0; i < visibleCount; i++) {
      const idx = startIdx + i;
      const barTime = (idx / totalPeaks) * dur;
      const x = ((barTime - viewWindow.start) / span) * w;

      const peakAmp = Math.min(1, activeEnvelope.peaks[idx] * ampFactor);
      const rmsAmp = Math.min(peakAmp, activeEnvelope.rms[idx] * ampFactor);

      // Apply fade-in / fade-out attenuation visually if provided
      let envMult = 1;
      if (fadeInSec > 0 && barTime < fadeInSec) {
        envMult *= Math.max(0.08, barTime / fadeInSec);
      }
      if (fadeOutSec > 0 && activeDuration > 0 && barTime > activeDuration - fadeOutSec) {
        envMult *= Math.max(0.08, (activeDuration - barTime) / fadeOutSec);
      }

      const peakH = Math.max(3, peakAmp * envMult * (h * 0.84));
      const rmsH = Math.max(2, rmsAmp * envMult * (h * 0.84));
      const isPlayed = activeDuration > 0 && barTime <= activeTime;

      ctx.fillStyle = isPlayed ? playedActiveColor : unplayedColor;
      ctx.beginPath();
      ctx.roundRect(x, midY - peakH / 2, barW, peakH, Math.min(2, barW / 2));
      ctx.fill();

      ctx.fillStyle = isPlayed ? playedRmsColor : unplayedRmsColor;
      ctx.beginPath();
      ctx.roundRect(x, midY - rmsH / 2, barW, rmsH, Math.min(1.5, barW / 2));
      ctx.fill();
    }

    // Draw Fade-In / Fade-Out envelope curves if active
    if ((fadeInSec > 0 || fadeOutSec > 0) && activeDuration > 0) {
      ctx.save();
      ctx.strokeStyle = accentColor === "orange" ? "rgba(234, 88, 12, 0.7)" : "rgba(9, 9, 11, 0.55)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      if (fadeInSec > 0 && viewWindow.start < fadeInSec) {
        const x0 = ((0 - viewWindow.start) / span) * w;
        const x1 = ((fadeInSec - viewWindow.start) / span) * w;
        ctx.beginPath();
        ctx.moveTo(x0, h - 6);
        ctx.lineTo(x1, 6);
        ctx.stroke();
      }
      if (fadeOutSec > 0 && viewWindow.end > activeDuration - fadeOutSec) {
        const startFade = Math.max(0, activeDuration - fadeOutSec);
        const x0 = ((startFade - viewWindow.start) / span) * w;
        const x1 = ((activeDuration - viewWindow.start) / span) * w;
        ctx.beginPath();
        ctx.moveTo(x0, 6);
        ctx.lineTo(x1, h - 6);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Draw Start Offset marker if provided
    if (
      typeof offsetSec === "number" &&
      offsetSec > 0 &&
      offsetSec >= viewWindow.start &&
      offsetSec <= viewWindow.end
    ) {
      const ox = ((offsetSec - viewWindow.start) / span) * w;
      ctx.save();
      ctx.fillStyle = "rgba(234, 88, 12, 0.08)";
      ctx.fillRect(0, 0, Math.max(0, ox), h);
      ctx.strokeStyle = "#ea580c";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(ox, 0);
      ctx.lineTo(ox, h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "#ea580c";
      ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      const label = `IN ${formatPreciseTime(offsetSec)}`;
      const labelW = ctx.measureText(label).width + 8;
      ctx.fillRect(Math.min(w - labelW, ox + 3), 4, labelW, 15);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, Math.min(w - labelW + 4, ox + 7), 15);
      ctx.restore();
    }

    // Draw Hover Crosshair & Timestamp Tooltip
    if (hoverX !== null && hoverTime !== null && activeDuration > 0) {
      ctx.save();
      ctx.strokeStyle = "#71717a";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hoverX, 0);
      ctx.lineTo(hoverX, h);
      ctx.stroke();

      const timeStr = formatPreciseTime(hoverTime);
      ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      const boxW = ctx.measureText(timeStr).width + 10;
      const boxX = Math.min(w - boxW - 2, Math.max(2, hoverX - boxW / 2));
      ctx.fillStyle = "#18181b";
      ctx.beginPath();
      ctx.roundRect(boxX, 4, boxW, 16, 4);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(timeStr, boxX + 5, 15);
      ctx.restore();
    }

    // Draw Playhead
    if (activeDuration > 0 && activeTime >= viewWindow.start && activeTime <= viewWindow.end) {
      const px = ((activeTime - viewWindow.start) / span) * w;
      ctx.save();
      ctx.strokeStyle = accentColor === "orange" ? "#ea580c" : "#09090b";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();

      ctx.fillStyle = accentColor === "orange" ? "#ea580c" : "#09090b";
      ctx.beginPath();
      ctx.arc(px, 5, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }, [
    canvasSize,
    activeEnvelope,
    activeDuration,
    activeTime,
    viewWindow,
    accentColor,
    gainScale,
    fadeInSec,
    fadeOutSec,
    offsetSec,
    hoverX,
    hoverTime,
  ]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activeDuration <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDragging(true);
    const nextSec = xToTime(e.clientX);
    if (e.shiftKey && onOffsetChange) {
      onOffsetChange(Number(nextSec.toFixed(1)));
    } else {
      commitSeek(nextSec);
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
    const t = xToTime(e.clientX);
    setHoverX(x);
    setHoverTime(t);
    if (isDragging && activeDuration > 0) {
      if (e.shiftKey && onOffsetChange) {
        onOffsetChange(Number(t.toFixed(1)));
      } else {
        commitSeek(t);
      }
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (isDragging) {
      setIsDragging(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore if already released
      }
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (activeDuration <= 0) return;
    const step = Math.max(0.5, activeDuration * 0.03);
    if (e.key === "ArrowRight") {
      e.preventDefault();
      commitSeek(activeTime + step);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      commitSeek(activeTime - step);
    } else if (e.key === "Home") {
      e.preventDefault();
      commitSeek(0);
    } else if (e.key === "End") {
      e.preventDefault();
      commitSeek(activeDuration);
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      togglePlay();
    }
  };

  const hasAudio = Boolean(controlled ? true : resolvedDataUrl);

  if (!hasAudio && !isLoadingAudio) {
    return (
      <div
        className={`${
          bare ? "" : "border border-zinc-200 bg-zinc-50 rounded-lg"
        } px-3 py-4 text-xs text-zinc-500 text-center`}
      >
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className={bare ? "space-y-2" : "border border-zinc-200 bg-zinc-50 rounded-lg p-3 space-y-2"}>
      {!controlled && (
        <audio
          ref={audioRef}
          src={playbackUrl || undefined}
          preload="metadata"
          onLoadedMetadata={(e) => {
            const dur = e.currentTarget.duration;
            if (dur && Number.isFinite(dur)) setInternalDuration(dur);
          }}
          onTimeUpdate={(e) => setInternalTime(e.currentTarget.currentTime)}
          onPlay={() => setInternalPlaying(true)}
          onPause={() => setInternalPlaying(false)}
          onEnded={() => {
            setInternalPlaying(false);
            setInternalTime(0);
          }}
        />
      )}

      {(title || subtitle || showZoom) && (
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            {title && <div className="text-xs font-semibold text-zinc-900 truncate">{title}</div>}
            {subtitle && <div className="text-[11px] text-zinc-500 truncate">{subtitle}</div>}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {onOffsetChange && activeDuration > 0 && (
              <button
                type="button"
                onClick={() => onOffsetChange(Number(activeTime.toFixed(1)))}
                title="Set current playhead as Track Start Offset (or Shift+Click waveform)"
                className="px-2 py-0.5 text-[11px] font-medium text-orange-700 bg-orange-50 hover:bg-orange-100 border border-orange-200 rounded transition-colors cursor-pointer whitespace-nowrap"
              >
                Set In: {formatPreciseTime(activeTime)}
              </button>
            )}
            {showZoom && activeDuration > 0 && (
              <div className="inline-flex items-center bg-white border border-zinc-200 rounded-md overflow-hidden">
                <button
                  type="button"
                  aria-label="Zoom out waveform"
                  disabled={zoom === 1}
                  onClick={() => setZoom((z) => (z === 4 ? 2 : 1))}
                  className="p-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-35 cursor-pointer"
                >
                  <ZoomOut className="w-3 h-3" />
                </button>
                <span className="px-1.5 font-mono text-[10px] text-zinc-700 tabular-nums border-x border-zinc-200">
                  {zoom}x
                </span>
                <button
                  type="button"
                  aria-label="Zoom in waveform"
                  disabled={zoom === 4}
                  onClick={() => setZoom((z) => (z === 1 ? 2 : 4))}
                  className="p-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-35 cursor-pointer"
                >
                  <ZoomIn className="w-3 h-3" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="flex items-center gap-2.5">
        {showTransport && (
          <button
            type="button"
            disabled={!playbackUrl && !controlled}
            onClick={togglePlay}
            aria-label={activePlaying ? "Pause track waveform" : "Play track waveform"}
            className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 transition-colors cursor-pointer disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-600 ${
              accentColor === "orange"
                ? "bg-orange-600 text-white hover:bg-orange-700"
                : "bg-zinc-950 text-white hover:bg-zinc-800"
            }`}
          >
            {activePlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
          </button>
        )}

        <div ref={containerRef} className="relative flex-1 min-w-0">
          <canvas
            ref={canvasRef}
            tabIndex={0}
            role="slider"
            aria-label={title ? `${title} interactive waveform` : "Interactive audio waveform"}
            aria-valuemin={0}
            aria-valuemax={Math.round(activeDuration)}
            aria-valuenow={Math.round(activeTime)}
            aria-valuetext={`${formatPreciseTime(activeTime)} of ${formatPreciseTime(activeDuration)}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onPointerLeave={() => {
              setHoverX(null);
              setHoverTime(null);
            }}
            onKeyDown={handleKeyDown}
            style={{ height: `${height}px` }}
            className="w-full block rounded-md bg-white border border-zinc-200 cursor-ew-resize touch-none focus-visible:outline-2 focus-visible:outline-orange-600"
          />
          {isLoadingAudio && (
            <div className="absolute inset-0 bg-white/75 rounded-md flex items-center justify-center text-[11px] font-medium text-zinc-600 pointer-events-none">
              Decoding waveform...
            </div>
          )}
        </div>
      </div>

      {showTransport && (
        <div className="flex items-center justify-between text-[11px] text-zinc-500 font-mono tabular-nums">
          <span>
            {formatPreciseTime(activeTime)} / {formatPreciseTime(activeDuration)}
          </span>
          <span className="text-[10px] font-sans text-zinc-400">
            Click or drag to scrub{onOffsetChange ? " · Shift+Click to set In point" : ""}
          </span>
        </div>
      )}
    </div>
  );
}

export interface DualTrackMixerCanvasProps {
  voiceItemId: string;
  musicItemId: string;
  voiceTitle?: string;
  musicTitle?: string;
  voiceGain: number;
  musicGain: number;
  duckingDb: number;
  musicFadeInSec: number;
  musicFadeOutSec: number;
  musicOffsetSec: number;
  loopMusic: boolean;
  isPreviewing: boolean;
  previewTimeSec: number;
  onSeekPreview: (timeSec: number) => void;
}

export function DualTrackMixerCanvas({
  voiceItemId,
  musicItemId,
  voiceTitle,
  musicTitle,
  voiceGain,
  musicGain,
  duckingDb,
  musicFadeInSec,
  musicFadeOutSec,
  musicOffsetSec,
  loopMusic,
  isPreviewing,
  previewTimeSec,
  onSeekPreview,
}: DualTrackMixerCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [voiceEnv, setVoiceEnv] = useState<WaveformEnvelope | null>(null);
  const [musicEnv, setMusicEnv] = useState<WaveformEnvelope | null>(null);
  const [voiceDur, setVoiceDur] = useState(0);
  const [musicDur, setMusicDur] = useState(0);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [zoom, setZoom] = useState<1 | 2 | 4>(1);
  const [width, setWidth] = useState(720);

  const canvasHeight = 168;

  useEffect(() => {
    let cancelled = false;
    if (!voiceItemId) {
      setVoiceEnv(null);
      setVoiceDur(0);
      return;
    }
    getAudioDataUrl(voiceItemId)
      .then((url) => (url ? decodeAudioDataUrl(url) : null))
      .then((buf) => {
        if (cancelled || !buf) {
          if (!cancelled) {
            setVoiceEnv(null);
            setVoiceDur(0);
          }
          return;
        }
        setVoiceDur(buf.duration);
        setVoiceEnv(extractWaveformEnvelope(buf, 220));
      })
      .catch(() => {
        if (!cancelled) setVoiceEnv(null);
      });
    return () => {
      cancelled = true;
    };
  }, [voiceItemId]);

  useEffect(() => {
    let cancelled = false;
    if (!musicItemId) {
      setMusicEnv(null);
      setMusicDur(0);
      return;
    }
    getAudioDataUrl(musicItemId)
      .then((url) => (url ? decodeAudioDataUrl(url) : null))
      .then((buf) => {
        if (cancelled || !buf) {
          if (!cancelled) {
            setMusicEnv(null);
            setMusicDur(0);
          }
          return;
        }
        setMusicDur(buf.duration);
        setMusicEnv(extractWaveformEnvelope(buf, 220));
      })
      .catch(() => {
        if (!cancelled) setMusicEnv(null);
      });
    return () => {
      cancelled = true;
    };
  }, [musicItemId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0) setWidth(Math.floor(r.width));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const totalDuration = useMemo(() => {
    if (voiceDur > 0) {
      return Math.max(voiceDur + (musicDur > 0 ? 1.5 : 0), 1);
    }
    if (musicDur > 0) {
      return Math.max(musicDur - musicOffsetSec, 1);
    }
    return 0;
  }, [voiceDur, musicDur, musicOffsetSec]);

  const viewWindow = useMemo(() => {
    const dur = Math.max(0.01, totalDuration || 1);
    if (zoom === 1) return { start: 0, end: dur };
    const span = dur / zoom;
    let start = previewTimeSec - span / 2;
    if (start < 0) start = 0;
    if (start + span > dur) start = Math.max(0, dur - span);
    return { start, end: Math.min(dur, start + span) };
  }, [zoom, totalDuration, previewTimeSec]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(canvasHeight * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, canvasHeight);

    const rulerH = 22;
    const laneGap = 8;
    const laneH = (canvasHeight - rulerH - laneGap - 8) / 2;
    const lane1Top = rulerH + 4;
    const lane2Top = lane1Top + laneH + laneGap;

    const dur = Math.max(0.01, totalDuration || 1);
    const span = Math.max(0.01, viewWindow.end - viewWindow.start);

    // Top ruler
    ctx.fillStyle = "#fafafa";
    ctx.fillRect(0, 0, width, rulerH);
    ctx.strokeStyle = "#e4e4e7";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, rulerH + 0.5);
    ctx.lineTo(width, rulerH + 0.5);
    ctx.stroke();

    const tickCount = Math.min(12, Math.max(4, Math.floor(width / 80)));
    ctx.fillStyle = "#71717a";
    ctx.font = "500 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (let t = 0; t <= tickCount; t++) {
      const ratio = t / tickCount;
      const x = Math.round(ratio * width) + 0.5;
      const sec = viewWindow.start + ratio * span;
      ctx.strokeStyle = "#d4d4d8";
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 5);
      ctx.lineTo(x, rulerH);
      ctx.stroke();

      ctx.strokeStyle = "rgba(228, 228, 231, 0.5)";
      ctx.beginPath();
      ctx.moveTo(x, rulerH + 1);
      ctx.lineTo(x, canvasHeight);
      ctx.stroke();

      const lbl = formatPreciseTime(sec);
      const tx = t === tickCount ? x - ctx.measureText(lbl).width - 4 : x + 4;
      ctx.fillText(lbl, Math.max(4, tx), 14);
    }

    // Lane backgrounds & center lines
    [lane1Top, lane2Top].forEach((top) => {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, top, width, laneH);
      ctx.strokeStyle = "#f4f4f5";
      ctx.beginPath();
      ctx.moveTo(0, top + laneH / 2);
      ctx.lineTo(width, top + laneH / 2);
      ctx.stroke();
    });

    // Draw Track 01 (Voice)
    const bars = 200;
    const barSlot = width / bars;
    const barW = Math.max(1.5, Math.min(3.5, barSlot * 0.65));

    if (voiceEnv && voiceDur > 0) {
      const mid1 = lane1Top + laneH / 2;
      const vLen = voiceEnv.peaks.length;
      for (let b = 0; b < bars; b++) {
        const t = viewWindow.start + ((b + 0.5) / bars) * span;
        if (t > voiceDur) continue;
        const idx = Math.min(vLen - 1, Math.floor((t / voiceDur) * vLen));
        const amp = Math.min(1, voiceEnv.peaks[idx] * Math.min(1.25, Math.max(0.1, voiceGain)));
        const bh = Math.max(3, amp * (laneH * 0.8));
        const x = b * barSlot;
        const played = t <= previewTimeSec;
        ctx.fillStyle = played ? "#09090b" : "#a1a1aa";
        ctx.beginPath();
        ctx.roundRect(x, mid1 - bh / 2, barW, bh, 1.5);
        ctx.fill();
      }
    }

    // Draw Track 02 (Music + Ducking Envelope Curve)
    if (musicEnv && musicDur > 0) {
      const mid2 = lane2Top + laneH / 2;
      const mLen = musicEnv.peaks.length;
      const duckLinear = duckingDb < 0 ? Math.pow(10, duckingDb / 20) : 1;
      const fadeIn = Math.min(musicFadeInSec, totalDuration * 0.4);
      const fadeOut = Math.min(musicFadeOutSec, totalDuration * 0.4);
      const fadeOutStart = Math.max(fadeIn, totalDuration - fadeOut);

      const envPoints: Array<{ x: number; y: number }> = [];

      for (let b = 0; b < bars; b++) {
        const t = viewWindow.start + ((b + 0.5) / bars) * span;
        const srcT = t + musicOffsetSec;
        if (!loopMusic && srcT > musicDur) continue;
        const wrappedT = musicDur > 0 ? srcT % musicDur : 0;
        const mIdx = Math.min(mLen - 1, Math.floor((wrappedT / musicDur) * mLen));

        // Speech ducking check at time t
        let duckMult = 1;
        if (voiceEnv && voiceDur > 0 && t <= voiceDur && duckingDb < 0) {
          const vIdx = Math.min(
            voiceEnv.speechActive.length - 1,
            Math.floor((t / voiceDur) * voiceEnv.speechActive.length)
          );
          if (voiceEnv.speechActive[vIdx]) duckMult = duckLinear;
        }
        let fadeMult = 1;
        if (fadeIn > 0.05 && t < fadeIn) fadeMult *= t / fadeIn;
        if (fadeOut > 0.05 && t > fadeOutStart) {
          fadeMult *= Math.max(0.05, (totalDuration - t) / fadeOut);
        }

        const effectiveGain = Math.min(1.2, Math.max(0.06, musicGain * duckMult * fadeMult));
        const amp = Math.min(1, musicEnv.peaks[mIdx] * effectiveGain);
        const bh = Math.max(3, amp * (laneH * 0.8));
        const x = b * barSlot;
        const played = t <= previewTimeSec;

        ctx.fillStyle = played ? "#ea580c" : "#fed7aa";
        ctx.beginPath();
        ctx.roundRect(x, mid2 - bh / 2, barW, bh, 1.5);
        ctx.fill();

        const envY = lane2Top + laneH - Math.min(1, musicGain * duckMult * fadeMult) * (laneH - 6) - 3;
        envPoints.push({ x: x + barW / 2, y: envY });
      }

      if (envPoints.length > 1) {
        ctx.save();
        ctx.strokeStyle = "#9a3412";
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(envPoints[0].x, envPoints[0].y);
        for (let p = 1; p < envPoints.length; p++) {
          ctx.lineTo(envPoints[p].x, envPoints[p].y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // Lane badges in top-left of each lane (plain crisp monospace)
    ctx.font = "600 10px ui-sans-serif, system-ui, sans-serif";
    ctx.fillStyle = "rgba(255,255,255,0.88)";
    ctx.fillRect(4, lane1Top + 3, 180, 15);
    ctx.fillRect(4, lane2Top + 3, 195, 15);
    ctx.fillStyle = "#09090b";
    ctx.fillText(
      `01 VOICE · ${(voiceTitle || "None").slice(0, 22)}`,
      8,
      lane1Top + 14
    );
    ctx.fillStyle = "#c2410c";
    ctx.fillText(
      `02 MUSIC · ${(musicTitle || "None").slice(0, 22)}`,
      8,
      lane2Top + 14
    );

    // Hover crosshair
    if (hoverX !== null && hoverTime !== null && totalDuration > 0) {
      ctx.save();
      ctx.strokeStyle = "#71717a";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hoverX, rulerH);
      ctx.lineTo(hoverX, canvasHeight);
      ctx.stroke();

      const lbl = formatPreciseTime(hoverTime);
      ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      const bw = ctx.measureText(lbl).width + 10;
      const bx = Math.min(width - bw - 2, Math.max(2, hoverX - bw / 2));
      ctx.fillStyle = "#18181b";
      ctx.beginPath();
      ctx.roundRect(bx, 3, bw, 16, 4);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(lbl, bx + 5, 14);
      ctx.restore();
    }

    // Master preview playhead
    if (totalDuration > 0 && previewTimeSec >= viewWindow.start && previewTimeSec <= viewWindow.end) {
      const px = ((previewTimeSec - viewWindow.start) / span) * width;
      ctx.save();
      ctx.strokeStyle = isPreviewing ? "#ea580c" : "#09090b";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, rulerH);
      ctx.lineTo(px, canvasHeight);
      ctx.stroke();

      ctx.fillStyle = isPreviewing ? "#ea580c" : "#09090b";
      ctx.beginPath();
      ctx.moveTo(px - 4, rulerH);
      ctx.lineTo(px + 4, rulerH);
      ctx.lineTo(px, rulerH + 6);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }, [
    width,
    voiceEnv,
    musicEnv,
    voiceDur,
    musicDur,
    totalDuration,
    viewWindow,
    voiceGain,
    musicGain,
    duckingDb,
    musicFadeInSec,
    musicFadeOutSec,
    musicOffsetSec,
    loopMusic,
    previewTimeSec,
    isPreviewing,
    hoverX,
    hoverTime,
    voiceTitle,
    musicTitle,
  ]);

  if (!voiceItemId && !musicItemId) return null;

  const clientXToTime = (clientX: number) => {
    const canvas = canvasRef.current;
    if (!canvas || totalDuration <= 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return viewWindow.start + ratio * (viewWindow.end - viewWindow.start);
  };

  return (
    <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-950">
            Interactive Multi-Track Mix Timeline
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5">
            Real-time speech ducking curve ({duckingDb} dB), fade envelopes, and click-to-scrub master preview playhead.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="font-mono text-xs text-zinc-700 tabular-nums">
            {formatPreciseTime(previewTimeSec)} / {formatPreciseTime(totalDuration)}
          </span>
          <div className="inline-flex items-center bg-zinc-50 border border-zinc-200 rounded-md overflow-hidden">
            <button
              type="button"
              aria-label="Zoom out timeline"
              disabled={zoom === 1}
              onClick={() => setZoom((z) => (z === 4 ? 2 : 1))}
              className="p-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-35 cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="px-2 font-mono text-[11px] text-zinc-700 tabular-nums border-x border-zinc-200">
              {zoom}x
            </span>
            <button
              type="button"
              aria-label="Zoom in timeline"
              disabled={zoom === 4}
              onClick={() => setZoom((z) => (z === 1 ? 2 : 4))}
              className="p-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-35 cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      <div ref={containerRef} className="w-full">
        <canvas
          ref={canvasRef}
          tabIndex={0}
          role="slider"
          aria-label="Multi-track master timeline"
          aria-valuemin={0}
          aria-valuemax={Math.round(totalDuration)}
          aria-valuenow={Math.round(previewTimeSec)}
          onPointerDown={(e) => {
            if (totalDuration <= 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setIsDragging(true);
            onSeekPreview(clientXToTime(e.clientX));
          }}
          onPointerMove={(e) => {
            const canvas = canvasRef.current;
            if (!canvas) return;
            const rect = canvas.getBoundingClientRect();
            const x = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
            const t = clientXToTime(e.clientX);
            setHoverX(x);
            setHoverTime(t);
            if (isDragging && totalDuration > 0) {
              onSeekPreview(t);
            }
          }}
          onPointerUp={(e) => {
            if (isDragging) {
              setIsDragging(false);
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // ignore
              }
            }
          }}
          onPointerLeave={() => {
            setHoverX(null);
            setHoverTime(null);
          }}
          onKeyDown={(e) => {
            if (totalDuration <= 0) return;
            const step = Math.max(0.5, totalDuration * 0.03);
            if (e.key === "ArrowRight") {
              e.preventDefault();
              onSeekPreview(Math.min(totalDuration, previewTimeSec + step));
            } else if (e.key === "ArrowLeft") {
              e.preventDefault();
              onSeekPreview(Math.max(0, previewTimeSec - step));
            } else if (e.key === "Home") {
              e.preventDefault();
              onSeekPreview(0);
            } else if (e.key === "End") {
              e.preventDefault();
              onSeekPreview(totalDuration);
            }
          }}
          style={{ height: `${canvasHeight}px` }}
          className="w-full block rounded-lg border border-zinc-200 bg-zinc-50 cursor-ew-resize touch-none focus-visible:outline-2 focus-visible:outline-orange-600"
        />
      </div>
    </div>
  );
}
