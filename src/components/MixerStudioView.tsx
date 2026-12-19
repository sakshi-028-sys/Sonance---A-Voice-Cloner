import { useEffect, useRef, useState } from "react";
import { Layers, Mic, Music, Play, Search, Sliders, Square, Upload, Volume2 } from "lucide-react";
import {
  inferTrackRole,
  type LibraryItem,
  type MixerSettings,
  type TrackRole,
  type VoiceMasteringPreset,
} from "../types/studio";
import { decodeAudioDataUrl, masterVoiceWav, renderCombinedMixWav } from "../utils/audioMixer";
import { generateLocalUnderscoreWav, LOCAL_SYNTH_PRESETS, type LocalSynthStyle } from "../utils/audioSynth";
import { fileToBase64, formatDuration, getAudioDataUrl } from "../utils/audioStorage";
import { CanvasWaveform, DualTrackMixerCanvas } from "./CanvasWaveform";
import { WaveformPlayer } from "./WaveformPlayer";

interface MixerStudioViewProps {
  library: LibraryItem[];
  settings: MixerSettings;
  onUpdateSettings: (next: MixerSettings) => void;
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
  onSendToMusic: (prompt: string, bpm?: number, autoGenerate?: boolean) => void;
  onSearchWithItem: (item: LibraryItem, audioDataUrl: string) => void;
}

function getTrackRoleLabel(role: TrackRole): string {
  if (role === "voice") return "Voice";
  if (role === "music") return "Music Bed";
  if (role === "music-mix") return "Music Mix Only";
  if (role === "sfx") return "SFX";
  return "Voice + Music Master";
}

export function MixerStudioView({
  library,
  settings,
  onUpdateSettings,
  onAddLibraryItem,
  onUseInVoiceStudio,
  onSendToMusic,
  onSearchWithItem,
}: MixerStudioViewProps) {
  const voiceUploadRef = useRef<HTMLInputElement | null>(null);
  const musicUploadRef = useRef<HTMLInputElement | null>(null);
  const previewCtxRef = useRef<AudioContext | null>(null);
  const previewSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const previewBufferRef = useRef<AudioBuffer | null>(null);
  const previewStartOffsetRef = useRef<number>(0);
  const previewCtxStartRef = useRef<number>(0);

  const playableItems = library.filter((i) => i.hasAudio);
  const voiceCandidates = playableItems.filter((i) => {
    const role = inferTrackRole(i);
    return role === "voice" || role === "voice-music-master";
  });
  const musicCandidates = playableItems.filter((i) => {
    const role = inferTrackRole(i);
    return role === "music" || role === "music-mix" || role === "sfx" || i.kind === "uploaded";
  });

  const [quickBgStyle, setQuickBgStyle] = useState<LocalSynthStyle>("reel-groove");
  const [isCreatingBg, setIsCreatingBg] = useState(false);
  const [isRendering, setIsRendering] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewTimeSec, setPreviewTimeSec] = useState(0);
  const [error, setError] = useState("");
  const [mixedUrl, setMixedUrl] = useState("");
  const [mixedDuration, setMixedDuration] = useState(0);
  const [mixedItem, setMixedItem] = useState<LibraryItem | null>(null);

  // Auto-select valid voice & music tracks in a single clean update; never assign music-only items to Track 01
  useEffect(() => {
    let nextVoiceId = settings.voiceItemId;
    let nextMusicId = settings.musicItemId;
    let changed = false;

    if (nextVoiceId && !voiceCandidates.some((v) => v.id === nextVoiceId)) {
      nextVoiceId = "";
      changed = true;
    }
    if (nextMusicId && !musicCandidates.some((m) => m.id === nextMusicId)) {
      nextMusicId = "";
      changed = true;
    }
    if (!nextVoiceId && voiceCandidates.length > 0) {
      const pureVoice = voiceCandidates.find((v) => inferTrackRole(v) === "voice");
      if (pureVoice) {
        nextVoiceId = pureVoice.id;
        changed = true;
      }
    }
    if (!nextMusicId && musicCandidates.length > 0) {
      const preferred =
        musicCandidates.find((m) => inferTrackRole(m) === "music" && m.id !== nextVoiceId) ||
        musicCandidates.find((m) => m.id !== nextVoiceId);
      if (preferred) {
        nextMusicId = preferred.id;
        changed = true;
      }
    }

    if (changed) {
      onUpdateSettings({
        ...settings,
        voiceItemId: nextVoiceId,
        musicItemId: nextMusicId,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library.length, settings.voiceItemId, settings.musicItemId]);

  useEffect(() => {
    if (!isPreviewing) return;
    let rafId = 0;
    const tick = () => {
      const ctx = previewCtxRef.current;
      if (ctx) {
        const elapsed = Math.max(0, ctx.currentTime - previewCtxStartRef.current);
        const dur = previewBufferRef.current?.duration || 999;
        setPreviewTimeSec(Math.min(dur, previewStartOffsetRef.current + elapsed));
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPreviewing]);

  useEffect(() => {
    return () => {
      if (previewSourceRef.current) {
        try {
          previewSourceRef.current.stop();
        } catch {
          // ignore
        }
        previewSourceRef.current = null;
      }
      if (previewCtxRef.current) {
        void previewCtxRef.current.close();
        previewCtxRef.current = null;
      }
    };
  }, []);

  const selectedVoice = playableItems.find((i) => i.id === settings.voiceItemId);
  const selectedMusic = playableItems.find((i) => i.id === settings.musicItemId);

  const handleQuickUpload = async (file: File | undefined, role: "voice" | "music") => {
    if (!file) return;
    setError("");
    try {
      const { dataUrl } = await fileToBase64(file);
      let durationSec = 0;
      try {
        const decoded = await decodeAudioDataUrl(dataUrl);
        durationSec = decoded.duration;
      } catch {
        // Fallback
      }
      const newId = `${role}-${Date.now()}`;
      const newItem: LibraryItem = {
        id: newId,
        kind: role === "music" ? "music" : "uploaded",
        trackRole: role,
        title: file.name.replace(/\.[^.]+$/, ""),
        subtitle: `Uploaded ${role === "music" ? "BG Bed" : "Voice"} · ${formatDuration(durationSec)}`,
        promptOrTranscript: file.name,
        tags: [role, "uploaded"],
        createdAt: Date.now(),
        durationSec,
        mimeType: file.type || "audio/mpeg",
        hasAudio: true,
      };
      await onAddLibraryItem(newItem, dataUrl);
      onUpdateSettings({
        ...settings,
        ...(role === "voice" ? { voiceItemId: newId } : { musicItemId: newId }),
      });
    } catch {
      setError("Could not read that audio file. Please try an MP3 or WAV file.");
    }
  };

  const handleQuickCreateBgTrack = async () => {
    setIsCreatingBg(true);
    setError("");
    try {
      const preset = LOCAL_SYNTH_PRESETS.find((p) => p.id === quickBgStyle) || LOCAL_SYNTH_PRESETS[0];
      const targetDur = selectedVoice?.durationSec
        ? Math.min(90, Math.max(15, Math.ceil(selectedVoice.durationSec + 3)))
        : 30;

      const rendered = await generateLocalUnderscoreWav({
        style: quickBgStyle,
        bpm: preset.defaultBpm,
        durationSec: targetDur,
      });

      const newId = `music-${Date.now()}`;
      const newItem: LibraryItem = {
        id: newId,
        kind: "music",
        trackRole: "music",
        title: `${preset.label} (${preset.defaultBpm} BPM)`,
        subtitle: `48 kHz Local Synth · ${formatDuration(rendered.durationSec)}`,
        promptOrTranscript: preset.description,
        tags: ["music", "local-synth", quickBgStyle],
        createdAt: Date.now(),
        durationSec: rendered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: preset.defaultBpm,
      };
      await onAddLibraryItem(newItem, rendered.dataUrl);
      onUpdateSettings({ ...settings, musicItemId: newId });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate free BG track.");
    } finally {
      setIsCreatingBg(false);
    }
  };

  const stopLivePreview = () => {
    if (previewSourceRef.current) {
      previewSourceRef.current.onended = null;
      try {
        previewSourceRef.current.stop();
      } catch {
        // ignore
      }
      previewSourceRef.current = null;
    }
    if (previewCtxRef.current) {
      void previewCtxRef.current.close();
      previewCtxRef.current = null;
    }
    previewBufferRef.current = null;
    setIsPreviewing(false);
  };

  const startBufferPreviewFrom = (ctx: AudioContext, buf: AudioBuffer, offsetSec: number) => {
    if (previewSourceRef.current) {
      previewSourceRef.current.onended = null;
      try {
        previewSourceRef.current.stop();
      } catch {
        // ignore
      }
    }
    const clampedOffset = Math.min(Math.max(0, offsetSec), Math.max(0, buf.duration - 0.05));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    previewSourceRef.current = src;
    previewStartOffsetRef.current = clampedOffset;
    previewCtxStartRef.current = ctx.currentTime;
    src.onended = () => {
      setIsPreviewing(false);
      setPreviewTimeSec(0);
      previewSourceRef.current = null;
      if (previewCtxRef.current === ctx) {
        void ctx.close();
        previewCtxRef.current = null;
      }
    };
    setPreviewTimeSec(clampedOffset);
    setIsPreviewing(true);
    src.start(0, clampedOffset);
  };

  const handleToggleLivePreview = async (startAtSec?: number) => {
    if (isPreviewing && startAtSec === undefined) {
      stopLivePreview();
      return;
    }
    if (!settings.voiceItemId && !settings.musicItemId) {
      setError("Select or add at least one track to preview.");
      return;
    }
    setError("");
    try {
      const [voiceDataUrl, musicDataUrl] = await Promise.all([
        settings.voiceItemId ? getAudioDataUrl(settings.voiceItemId) : Promise.resolve(null),
        settings.musicItemId ? getAudioDataUrl(settings.musicItemId) : Promise.resolve(null),
      ]);
      const voicePreset = settings.voiceMastering || "raw";
      const processedVoiceDataUrl =
        voiceDataUrl && voicePreset !== "raw"
          ? (await masterVoiceWav(voiceDataUrl, voicePreset)).dataUrl
          : voiceDataUrl;

      const [voiceBuffer, musicBuffer] = await Promise.all([
        processedVoiceDataUrl ? decodeAudioDataUrl(processedVoiceDataUrl) : Promise.resolve(null),
        musicDataUrl ? decodeAudioDataUrl(musicDataUrl) : Promise.resolve(null),
      ]);

      const rendered = await renderCombinedMixWav(voiceBuffer, musicBuffer, {
        voiceGain: settings.voiceGain,
        musicGain: settings.musicGain,
        duckingDb: settings.duckingDb,
        musicFadeInSec: settings.musicFadeInSec,
        musicFadeOutSec: settings.musicFadeOutSec,
        musicOffsetSec: settings.musicOffsetSec,
        loopMusic: settings.loopMusic,
      });

      if (previewCtxRef.current) {
        void previewCtxRef.current.close();
      }
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      previewCtxRef.current = ctx;
      const arr = await rendered.blob.arrayBuffer();
      const buf = await ctx.decodeAudioData(arr);
      previewBufferRef.current = buf;
      startBufferPreviewFrom(ctx, buf, startAtSec ?? previewTimeSec ?? 0);
    } catch (err) {
      stopLivePreview();
      setError(err instanceof Error ? err.message : "Could not preview mix.");
    }
  };

  const handleSeekMultiTrackTimeline = (nextSec: number) => {
    setPreviewTimeSec(nextSec);
    if (isPreviewing && previewCtxRef.current && previewBufferRef.current) {
      startBufferPreviewFrom(previewCtxRef.current, previewBufferRef.current, nextSec);
    }
  };

  const handleRenderMix = async () => {
    if (!settings.voiceItemId && !settings.musicItemId) {
      setError("Select at least one track to render a master mix.");
      return;
    }
    stopLivePreview();
    setIsRendering(true);
    setError("");

    try {
      const [voiceDataUrl, musicDataUrl] = await Promise.all([
        settings.voiceItemId ? getAudioDataUrl(settings.voiceItemId) : Promise.resolve(null),
        settings.musicItemId ? getAudioDataUrl(settings.musicItemId) : Promise.resolve(null),
      ]);

      const voicePreset = settings.voiceMastering || "raw";
      const processedVoiceDataUrl =
        voiceDataUrl && voicePreset !== "raw"
          ? (await masterVoiceWav(voiceDataUrl, voicePreset)).dataUrl
          : voiceDataUrl;

      const [voiceBuffer, musicBuffer] = await Promise.all([
        processedVoiceDataUrl ? decodeAudioDataUrl(processedVoiceDataUrl) : Promise.resolve(null),
        musicDataUrl ? decodeAudioDataUrl(musicDataUrl) : Promise.resolve(null),
      ]);

      const result = await renderCombinedMixWav(voiceBuffer, musicBuffer, {
        voiceGain: settings.voiceGain,
        musicGain: settings.musicGain,
        duckingDb: settings.duckingDb,
        musicFadeInSec: settings.musicFadeInSec,
        musicFadeOutSec: settings.musicFadeOutSec,
        musicOffsetSec: settings.musicOffsetSec,
        loopMusic: settings.loopMusic,
      });

      setMixedUrl(result.dataUrl);
      setMixedDuration(result.durationSec);

      const hasVoice = Boolean(voiceBuffer);
      const hasMusic = Boolean(musicBuffer);
      const renderedRole: TrackRole =
        !hasVoice && hasMusic
          ? "music-mix"
          : hasVoice && !hasMusic
            ? "voice"
            : "voice-music-master";
      const renderedKind: LibraryItem["kind"] =
        renderedRole === "music-mix"
          ? "music"
          : renderedRole === "voice"
            ? "voice"
            : "mix";

      const mixTitle =
        renderedRole === "music-mix"
          ? `${selectedMusic?.title || "Background Music"} (Music Mix)`
          : renderedRole === "voice"
            ? `${selectedVoice?.title || "Voiceover"} (Mastered)`
            : [selectedVoice?.title || "", selectedMusic?.title ? `+ ${selectedMusic.title}` : ""]
                .filter(Boolean)
                .join(" ");

      const newItem: LibraryItem = {
        id: `mix-${Date.now()}`,
        kind: renderedKind,
        trackRole: renderedRole,
        title: mixTitle || "Combined Master Mix",
        subtitle: `${getTrackRoleLabel(renderedRole)} · ${formatDuration(result.durationSec)}${hasVoice && hasMusic ? ` · Ducking ${settings.duckingDb} dB` : ""}`,
        promptOrTranscript:
          renderedRole === "music-mix"
            ? `Music-only mix from ${selectedMusic?.title || "Music Track"}`
            : `Combined mix of ${selectedVoice?.title || "Voice"}${hasMusic ? ` and ${selectedMusic?.title || "Music"}` : ""}`,
        tags:
          renderedRole === "music-mix"
            ? ["mix", "music-only", "wav"]
            : ["mix", "master", "wav"],
        createdAt: Date.now(),
        durationSec: result.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: selectedMusic?.bpm,
      };

      await onAddLibraryItem(newItem, result.dataUrl);
      setMixedItem(newItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to render combined audio mix.");
    } finally {
      setIsRendering(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-zinc-200 pb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-zinc-950">
            Studio Multi-Track Mixer
          </h1>
          <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
            Blend any voiceover or MP3 with a background music bed using automatic speech ducking, live preview, and WAV / 320 kbps MP3 export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={!settings.voiceItemId && !settings.musicItemId}
            onClick={() => void handleToggleLivePreview()}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
              isPreviewing
                ? "bg-orange-600 text-white border-orange-600 hover:bg-orange-700"
                : "bg-white text-zinc-800 border-zinc-200 hover:bg-zinc-50 disabled:opacity-50"
            }`}
          >
            {isPreviewing ? <Square className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            {isPreviewing ? "Stop Preview" : "Live Preview Mix"}
          </button>

          <button
            type="button"
            disabled={isRendering || (!settings.voiceItemId && !settings.musicItemId)}
            onClick={handleRenderMix}
            className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <Layers className="w-4 h-4" />
            {isRendering ? "Rendering Master..." : "Render & Export Mix"}
          </button>
        </div>
      </div>

      <div className="space-y-6">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Track 1: Foreground */}
          <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-zinc-500">Track 01</div>
                <h2 className="text-base font-semibold text-zinc-950">Foreground Voice / MP3</h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => voiceUploadRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload Voice
                </button>
                <input
                  ref={voiceUploadRef}
                  type="file"
                  accept="audio/*,.mp3,.wav,.m4a,.ogg"
                  className="hidden"
                  onChange={(e) => {
                    void handleQuickUpload(e.target.files?.[0], "voice");
                    e.target.value = "";
                  }}
                />
                <Volume2 className="w-4 h-4 text-zinc-400" />
              </div>
            </div>

            <div>
              <label htmlFor="voice-track-select" className="text-xs text-zinc-500 block mb-1.5">
                Source Audio ({voiceCandidates.length} available)
              </label>
              <select
                id="voice-track-select"
                value={settings.voiceItemId}
                onChange={(e) =>
                  onUpdateSettings({ ...settings, voiceItemId: e.target.value })
                }
                className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2.5 focus:outline-none focus:border-zinc-950"
              >
                <option value="">None (Music Only)</option>
                {voiceCandidates.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title} ({formatDuration(item.durationSec)})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
              <div>
                <div className="flex items-center justify-between text-xs mb-2">
                  <span className="text-zinc-600">Voice Level</span>
                  <span className="font-mono text-zinc-950 tabular-nums">
                    {Math.round(settings.voiceGain * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={settings.voiceGain}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, voiceGain: Number(e.target.value) })
                  }
                  className="w-full studio-slider"
                />
              </div>

              <div>
                <label htmlFor="mixer-voice-mastering" className="text-xs text-zinc-600 block mb-1.5">
                  Track 01 Mastering
                </label>
                <select
                  id="mixer-voice-mastering"
                  value={settings.voiceMastering || "raw"}
                  onChange={(e) =>
                    onUpdateSettings({
                      ...settings,
                      voiceMastering: e.target.value as VoiceMasteringPreset,
                    })
                  }
                  className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 text-zinc-900 focus:outline-none focus:border-zinc-950"
                >
                  <option value="raw">Original (Keep Source Audio)</option>
                  <option value="studio-pure">Studio Pure (48 kHz Uncolored)</option>
                  <option value="reel-punch">Reel Punch (48 kHz EQ + Comp)</option>
                  <option value="warm-friendly">Warm Friendly Broadcast (48 kHz)</option>
                </select>
              </div>
            </div>

            {selectedVoice && (
              <CanvasWaveform
                libraryItemId={selectedVoice.id}
                title={selectedVoice.title}
                subtitle={`Track 01 · ${getTrackRoleLabel(inferTrackRole(selectedVoice))} · ${formatDuration(selectedVoice.durationSec)}`}
                accentColor="dark"
                gainScale={settings.voiceGain}
                height={62}
                bars={160}
              />
            )}

            {selectedVoice && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onUseInVoiceStudio(selectedVoice)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer"
                >
                  <Mic className="w-3.5 h-3.5" />
                  Clone / Use Track 01 in Voice Studio
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const url = await getAudioDataUrl(selectedVoice.id);
                    if (url) onSearchWithItem(selectedVoice, url);
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5" />
                  Match BG in Smart Match
                </button>
              </div>
            )}

            {voiceCandidates.length === 0 && (
              <div className="text-xs text-zinc-500 bg-zinc-50 border border-zinc-200 rounded-lg p-3">
                Upload an MP3/WAV above or generate a voiceover in Voice Studio to load Track 01.
              </div>
            )}
          </div>

          {/* Track 2: Background Music */}
          <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-orange-600">Track 02</div>
                <h2 className="text-base font-semibold text-zinc-950">Background Music Bed</h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => musicUploadRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload Music
                </button>
                <input
                  ref={musicUploadRef}
                  type="file"
                  accept="audio/*,.mp3,.wav,.m4a,.ogg"
                  className="hidden"
                  onChange={(e) => {
                    void handleQuickUpload(e.target.files?.[0], "music");
                    e.target.value = "";
                  }}
                />
                <Volume2 className="w-4 h-4 text-orange-500" />
              </div>
            </div>

            <div>
              <label htmlFor="music-track-select" className="text-xs text-zinc-500 block mb-1.5">
                Source Underscore ({musicCandidates.length} available)
              </label>
              <select
                id="music-track-select"
                value={settings.musicItemId}
                onChange={(e) =>
                  onUpdateSettings({ ...settings, musicItemId: e.target.value })
                }
                className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2.5 focus:outline-none focus:border-zinc-950"
              >
                <option value="">None (Voice Only)</option>
                {musicCandidates.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title} ({formatDuration(item.durationSec)})
                  </option>
                ))}
              </select>
            </div>

            {/* Instant 1-Click Free Local BG Bed right inside Mixer */}
            <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3 space-y-2">
              <div className="text-xs font-medium text-zinc-700 flex items-center gap-1.5">
                <Sliders className="w-3.5 h-3.5 text-orange-600" />
                Quick Add Free BG Bed (0 Limit)
              </div>
              <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                <select
                  aria-label="Quick BG beat style"
                  value={quickBgStyle}
                  onChange={(e) => setQuickBgStyle(e.target.value as LocalSynthStyle)}
                  className="flex-1 text-xs bg-white border border-zinc-200 rounded-lg px-2.5 py-2 text-zinc-900 focus:outline-none focus:border-zinc-950"
                >
                  {LOCAL_SYNTH_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label} ({p.defaultBpm} BPM)
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={isCreatingBg}
                  onClick={handleQuickCreateBgTrack}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Music className="w-3.5 h-3.5" />
                  {isCreatingBg ? "Creating..." : "Create & Load BG"}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <div className="flex items-center justify-between text-xs mb-2">
                  <span className="text-zinc-600">Music Level</span>
                  <span className="font-mono text-zinc-950 tabular-nums">
                    {Math.round(settings.musicGain * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={settings.musicGain}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, musicGain: Number(e.target.value) })
                  }
                  className="w-full studio-slider"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs mb-2">
                  <span className="text-zinc-600">Speech Auto-Ducking</span>
                  <span className="font-mono text-zinc-950 tabular-nums">
                    {settings.duckingDb} dB
                  </span>
                </div>
                <input
                  type="range"
                  min={-24}
                  max={0}
                  step={1}
                  value={settings.duckingDb}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, duckingDb: Number(e.target.value) })
                  }
                  className="w-full studio-slider"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 pt-2 border-t border-zinc-100">
              <div>
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="text-zinc-500">Fade In</span>
                  <span className="font-mono tabular-nums text-zinc-800">
                    {settings.musicFadeInSec}s
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={5}
                  step={0.5}
                  value={settings.musicFadeInSec}
                  onChange={(e) =>
                    onUpdateSettings({
                      ...settings,
                      musicFadeInSec: Number(e.target.value),
                    })
                  }
                  className="w-full studio-slider"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="text-zinc-500">Fade Out</span>
                  <span className="font-mono tabular-nums text-zinc-800">
                    {settings.musicFadeOutSec}s
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={6}
                  step={0.5}
                  value={settings.musicFadeOutSec}
                  onChange={(e) =>
                    onUpdateSettings({
                      ...settings,
                      musicFadeOutSec: Number(e.target.value),
                    })
                  }
                  className="w-full studio-slider"
                />
              </div>

              <div className="flex items-end">
                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({ ...settings, loopMusic: !settings.loopMusic })
                  }
                  className={`w-full py-1.5 px-2.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                    settings.loopMusic
                      ? "bg-zinc-950 text-white border-zinc-950"
                      : "bg-zinc-50 text-zinc-700 border-zinc-200 hover:bg-zinc-100"
                  }`}
                >
                  Loop: {settings.loopMusic ? "On" : "Off"}
                </button>
              </div>
            </div>
            {selectedMusic && (
              <div className="space-y-1.5">
                <CanvasWaveform
                  libraryItemId={selectedMusic.id}
                  title={selectedMusic.title}
                  subtitle={`Track 02 · ${selectedMusic.bpm ? `${selectedMusic.bpm} BPM · ` : ""}${formatDuration(selectedMusic.durationSec)}`}
                  accentColor="orange"
                  gainScale={settings.musicGain}
                  fadeInSec={settings.musicFadeInSec}
                  fadeOutSec={settings.musicFadeOutSec}
                  offsetSec={settings.musicOffsetSec}
                  onOffsetChange={(nextSec) =>
                    onUpdateSettings({ ...settings, musicOffsetSec: nextSec })
                  }
                  height={62}
                  bars={160}
                />
                {settings.musicOffsetSec > 0 && (
                  <div className="flex items-center justify-between text-[11px] text-zinc-600 px-1">
                    <span className="font-mono tabular-nums">
                      Track 02 Start Offset: {settings.musicOffsetSec.toFixed(1)}s
                    </span>
                    <button
                      type="button"
                      onClick={() => onUpdateSettings({ ...settings, musicOffsetSec: 0 })}
                      className="text-orange-600 hover:text-orange-700 font-medium cursor-pointer"
                    >
                      Reset Offset
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {(selectedVoice || selectedMusic) && (
          <DualTrackMixerCanvas
            voiceItemId={settings.voiceItemId}
            musicItemId={settings.musicItemId}
            voiceTitle={selectedVoice?.title}
            musicTitle={selectedMusic?.title}
            voiceGain={settings.voiceGain}
            musicGain={settings.musicGain}
            duckingDb={settings.duckingDb}
            musicFadeInSec={settings.musicFadeInSec}
            musicFadeOutSec={settings.musicFadeOutSec}
            musicOffsetSec={settings.musicOffsetSec}
            loopMusic={settings.loopMusic}
            isPreviewing={isPreviewing}
            previewTimeSec={previewTimeSec}
            onSeekPreview={handleSeekMultiTrackTimeline}
          />
        )}

        {error && (
          <div className="border border-red-200 bg-red-50 text-red-800 rounded-xl px-4 py-3 text-sm">
            {error}
          </div>
        )}

        {mixedUrl && (
          <div className="space-y-3">
            <WaveformPlayer
              audioDataUrl={mixedUrl}
              title={mixedItem?.title || "Combined Studio Master"}
              meta={`Stereo 16-bit WAV · ${formatDuration(mixedDuration)} · Auto-ducked ${settings.duckingDb} dB`}
              downloadName="sonance-combined-master"
              accentColor="orange"
            />
            {mixedItem && (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => onUseInVoiceStudio(mixedItem, mixedUrl)}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer"
                >
                  <Mic className="w-4 h-4" />
                  Use Master in Voice Studio
                </button>
                <button
                  type="button"
                  onClick={() => onSearchWithItem(mixedItem, mixedUrl)}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                >
                  <Search className="w-4 h-4" />
                  Match Similar in Smart Match
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onSendToMusic(
                      selectedMusic?.promptOrTranscript || mixedItem.promptOrTranscript,
                      selectedMusic?.bpm || 96,
                      false
                    )
                  }
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                >
                  <Music className="w-4 h-4" />
                  Open in Music Studio
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
