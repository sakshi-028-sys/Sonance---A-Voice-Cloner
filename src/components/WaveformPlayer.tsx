import { useEffect, useRef, useState } from "react";
import { Download, Pause, Play } from "lucide-react";
import {
  convertAudioDataUrlToMp3,
  dataUrlToObjectUrl,
  decodeAudioDataUrl,
  extractWaveformPeaks,
} from "../utils/audioMixer";
import { formatDuration } from "../utils/audioStorage";

interface WaveformPlayerProps {
  audioDataUrl: string;
  title: string;
  meta?: string;
  downloadName?: string;
  accentColor?: "dark" | "orange";
  compact?: boolean;
  externalPlayCommand?: { key: number; action: "play" | "pause" } | null;
  onPlayStateChange?: (playing: boolean) => void;
}

export function WaveformPlayer({
  audioDataUrl,
  title,
  meta,
  downloadName = "sonance-audio.wav",
  accentColor = "dark",
  compact = false,
  externalPlayCommand,
  onPlayStateChange,
}: WaveformPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingPlayRef = useRef(false);
  const lastCommandKeyRef = useRef<number>(0);
  const [playbackUrl, setPlaybackUrl] = useState<string>("");
  const [resolvedForUrl, setResolvedForUrl] = useState<string>("");
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isEncodingMp3, setIsEncodingMp3] = useState(false);
  const [encodeError, setEncodeError] = useState("");
  const [peaks, setPeaks] = useState<number[]>(() =>
    Array.from({ length: 56 }, (_, i) => 0.25 + 0.45 * Math.abs(Math.sin(i * 0.45)))
  );

  const updatePlayingState = (next: boolean) => {
    setIsPlaying(next);
    onPlayStateChange?.(next);
  };

  useEffect(() => {
    let cancelled = false;
    let objectUrl = "";
    updatePlayingState(false);
    setCurrentTime(0);

    const syncUrl = dataUrlToObjectUrl(audioDataUrl);
    if (syncUrl) {
      objectUrl = syncUrl;
      setPlaybackUrl(syncUrl);
      setResolvedForUrl(audioDataUrl);
    } else {
      setPlaybackUrl(audioDataUrl);
      setResolvedForUrl(audioDataUrl);
      fetch(audioDataUrl)
        .then((res) => res.blob())
        .then((blob) => {
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setPlaybackUrl(objectUrl);
          setResolvedForUrl(audioDataUrl);
        })
        .catch(() => {
          if (!cancelled) {
            setPlaybackUrl(audioDataUrl);
            setResolvedForUrl(audioDataUrl);
          }
        });
    }

    decodeAudioDataUrl(audioDataUrl)
      .then((buf) => {
        if (cancelled) return;
        setDuration(buf.duration);
        setPeaks(extractWaveformPeaks(buf, compact ? 44 : 64));
      })
      .catch(() => {
        // Fallback duration handled by HTMLAudioElement onLoadedMetadata
      });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioDataUrl, compact]);

  useEffect(() => {
    if (
      !externalPlayCommand ||
      resolvedForUrl !== audioDataUrl ||
      !playbackUrl ||
      externalPlayCommand.key === lastCommandKeyRef.current
    ) {
      return;
    }
    lastCommandKeyRef.current = externalPlayCommand.key;
    const audio = audioRef.current;
    if (!audio) {
      pendingPlayRef.current = externalPlayCommand.action === "play";
      return;
    }
    if (externalPlayCommand.action === "pause") {
      pendingPlayRef.current = false;
      audio.pause();
      updatePlayingState(false);
    } else {
      pendingPlayRef.current = true;
      audio
        .play()
        .then(() => {
          pendingPlayRef.current = false;
          updatePlayingState(true);
        })
        .catch(() => {
          // Will retry in onCanPlay once source finishes loading
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalPlayCommand, playbackUrl, resolvedForUrl, audioDataUrl]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      pendingPlayRef.current = false;
      audio.pause();
      updatePlayingState(false);
    } else {
      audio
        .play()
        .then(() => updatePlayingState(true))
        .catch(() => updatePlayingState(false));
    }
  };

  const handleSeek = (index: number) => {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    const target = (index / peaks.length) * duration;
    audio.currentTime = target;
    setCurrentTime(target);
  };

  const baseName = downloadName.replace(/\.(wav|mp3|webm|m4a|ogg)$/i, "") || "sonance-audio";
  const isAlreadyMp3 = audioDataUrl.startsWith("data:audio/mpeg");

  const handleDownloadMp3 = async () => {
    setEncodeError("");
    if (isAlreadyMp3) {
      const a = document.createElement("a");
      a.href = playbackUrl || audioDataUrl;
      a.download = `${baseName}.mp3`;
      a.click();
      return;
    }
    setIsEncodingMp3(true);
    try {
      const { blob } = await convertAudioDataUrlToMp3(audioDataUrl, 320);
      const mp3Url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = mp3Url;
      a.download = `${baseName}.mp3`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(mp3Url), 5000);
    } catch (err) {
      setEncodeError(err instanceof Error ? err.message : "Could not encode MP3.");
    } finally {
      setIsEncodingMp3(false);
    }
  };

  const progress = duration > 0 ? currentTime / duration : 0;

  return (
    <div className="border border-zinc-200 bg-white rounded-xl p-4">
      <audio
        ref={audioRef}
        src={playbackUrl || undefined}
        preload="auto"
        onCanPlay={(e) => {
          if (pendingPlayRef.current) {
            pendingPlayRef.current = false;
            e.currentTarget
              .play()
              .then(() => updatePlayingState(true))
              .catch(() => updatePlayingState(false));
          }
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (el.duration && Number.isFinite(el.duration)) {
            setDuration(el.duration);
          }
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onPlay={() => updatePlayingState(true)}
        onPause={() => updatePlayingState(false)}
        onEnded={() => {
          updatePlayingState(false);
          setCurrentTime(0);
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-zinc-950 truncate">{title}</div>
          {meta && <div className="text-xs text-zinc-500 mt-0.5 truncate">{meta}</div>}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="font-mono text-xs text-zinc-500 tabular-nums mr-1">
            {formatDuration(currentTime)} / {formatDuration(duration)}
          </span>
          {!isAlreadyMp3 && (
            <a
              href={playbackUrl || audioDataUrl}
              download={`${baseName}.wav`}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              WAV
            </a>
          )}
          <button
            type="button"
            disabled={isEncodingMp3}
            onClick={handleDownloadMp3}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            {isEncodingMp3 ? "Encoding..." : "MP3"}
          </button>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={isPlaying ? "Pause audio" : "Play audio"}
          className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
            accentColor === "orange"
              ? "bg-orange-600 text-white hover:bg-orange-700"
              : "bg-zinc-950 text-white hover:bg-zinc-800"
          }`}
        >
          {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
        </button>

        <div
          className="flex-1 flex items-center gap-[3px] h-11 cursor-pointer select-none"
          role="slider"
          aria-label="Audio playback progress"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
        >
          {peaks.map((peak, idx) => {
            const barRatio = idx / peaks.length;
            const active = barRatio <= progress;
            return (
              <button
                key={idx}
                type="button"
                onClick={() => handleSeek(idx)}
                aria-label={`Seek to ${Math.round(barRatio * 100)}%`}
                className="flex-1 h-full flex items-center justify-center group focus:outline-none"
              >
                <span
                  style={{ height: `${Math.max(14, Math.round(peak * 100))}%` }}
                  className={`w-full rounded-xs transition-colors ${
                    active
                      ? accentColor === "orange"
                        ? "bg-orange-600"
                        : "bg-zinc-950"
                      : "bg-zinc-200 group-hover:bg-zinc-400"
                  }`}
                />
              </button>
            );
          })}
        </div>
      </div>
      {encodeError && (
        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-1.5 mt-2">
          {encodeError}
        </div>
      )}
    </div>
  );
}
