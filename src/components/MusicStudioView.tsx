import { useEffect, useRef, useState } from "react";
import {
  AudioLines,
  Layers,
  Mic,
  Music,
  Search,
  Sliders,
  Upload,
} from "lucide-react";
import {
  STARTER_BLUEPRINTS,
  type ClonedVoiceProfile,
  type LibraryItem,
  type LocalEngineConfig,
} from "../types/studio";
import {
  decodeAudioDataUrl,
  masterVoiceWav,
  renderCombinedMixWav,
} from "../utils/audioMixer";
import {
  estimateAudioEnergyOffline,
  generateLocalUnderscoreWav,
  LOCAL_SYNTH_PRESETS,
  pickStyleFromPrompt,
  suggestBgMusicPromptOffline,
  type GrooveIntensity,
  type InstrumentTexture,
  type LocalSynthStyle,
} from "../utils/audioSynth";
import { fileToBase64, getAudioDataUrl } from "../utils/audioStorage";
import { analyzeReferenceAudio } from "../utils/referencePreprocess";
import {
  synthesizeBrowserCloneClient,
  transcribeAudioLocalClient,
} from "../utils/browserCloneClient";
import { isBrowserNativeModelId, type BrowserCloneModelId } from "../utils/browserCloneModels";
import { WaveformPlayer } from "./WaveformPlayer";

interface MusicStudioViewProps {
  initialPrompt?: string;
  initialBpm?: number;
  autoGenerateTrigger?: number;
  library: LibraryItem[];
  clonedVoices?: ClonedVoiceProfile[];
  localEngineConfig?: LocalEngineConfig;
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onSendToMixerMusic: (itemId: string) => void;
  onSendToMixerPair: (voiceId: string, musicId: string) => void;
  onSearchWithItem: (item: LibraryItem, audioDataUrl: string) => void;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
  onOpenTrueVoiceClone?: () => void;
}

interface ExtractedReferenceSummary {
  fileName: string;
  musicTitle: string;
  detectedBpm: number;
  recommendedSynthStyle: LocalSynthStyle;
  instrumentTexture: InstrumentTexture;
  intensity: GrooveIntensity;
  mood: string;
  musicalSummary: string;
  recommendedDuckingDb: number;
  hasSpeech: boolean;
  transcript?: string;
}

const TEXTURE_OPTIONS: Array<{ id: InstrumentTexture; label: string }> = [
  { id: "rhodes", label: "Warm Rhodes" },
  { id: "piano", label: "Felt Piano" },
  { id: "cinematic-strings", label: "Cinematic Strings" },
  { id: "electronic-pluck", label: "Synth Pluck" },
];

const INTENSITY_OPTIONS: Array<{ id: GrooveIntensity; label: string }> = [
  { id: "chill", label: "Chill" },
  { id: "balanced", label: "Balanced" },
  { id: "punchy", label: "Punchy" },
];

export function MusicStudioView({
  initialPrompt,
  initialBpm,
  autoGenerateTrigger = 0,
  library,
  clonedVoices = [],
  localEngineConfig,
  onAddLibraryItem,
  onSendToMixerMusic,
  onSendToMixerPair,
  onSearchWithItem,
  onUseInVoiceStudio,
  onOpenTrueVoiceClone,
}: MusicStudioViewProps) {
  const refMediaInputRef = useRef<HTMLInputElement | null>(null);
  const lastAutoTriggerRef = useRef<number>(0);

  const [prompt, setPrompt] = useState<string>(
    initialPrompt || STARTER_BLUEPRINTS[0].promptOrTranscript
  );
  const [synthStyle, setSynthStyle] = useState<LocalSynthStyle>("reel-groove");
  const [instrumentTexture, setInstrumentTexture] = useState<InstrumentTexture>("rhodes");
  const [grooveIntensity, setGrooveIntensity] = useState<GrooveIntensity>("balanced");
  const [synthBpm, setSynthBpm] = useState<number>(initialBpm || 96);
  const [synthDurationSec, setSynthDurationSec] = useState<number>(30);

  // Reference MP3/MP4 Local Extractor state
  const [isAnalyzingRef, setIsAnalyzingRef] = useState(false);
  const [extractedRef, setExtractedRef] = useState<ExtractedReferenceSummary | null>(null);

  // Optional Combined True-Cloned Voice + Recreated BG Music Render state
  const [includeVoiceover, setIncludeVoiceover] = useState(false);
  const [selectedClonedVoiceId, setSelectedClonedVoiceId] = useState<string>(
    clonedVoices[0]?.id || ""
  );
  const [voiceScript, setVoiceScript] = useState<string>("");
  const [duckingDb, setDuckingDb] = useState<number>(-14);

  const [isGenerating, setIsGenerating] = useState(false);
  const [renderStepLabel, setRenderStepLabel] = useState("");
  const [error, setError] = useState("");

  const [generatedUrl, setGeneratedUrl] = useState("");
  const [generatedItem, setGeneratedItem] = useState<LibraryItem | null>(null);

  useEffect(() => {
    if (clonedVoices.length > 0 && !clonedVoices.some((c) => c.id === selectedClonedVoiceId)) {
      setSelectedClonedVoiceId(clonedVoices[0].id);
    }
  }, [clonedVoices, selectedClonedVoiceId]);

  const activeClonedVoice = clonedVoices.find((c) => c.id === selectedClonedVoiceId) || clonedVoices[0] || null;

  const latestVoiceItem = library.find(
    (i) => i.hasAudio && (i.kind === "voice" || i.kind === "uploaded")
  );

  const renderLocalSynthTrack = async (
    styleToUse: LocalSynthStyle,
    bpmToUse: number,
    durationToUse: number,
    promptHint: string,
    textureToUse: InstrumentTexture = instrumentTexture,
    intensityToUse: GrooveIntensity = grooveIntensity,
    customTitle?: string
  ) => {
    setIsGenerating(true);
    setRenderStepLabel("Rendering 48 kHz Stereo BG Track...");
    setError("");
    try {
      const rendered = await generateLocalUnderscoreWav({
        style: styleToUse,
        bpm: bpmToUse,
        durationSec: durationToUse,
        instrumentTexture: textureToUse,
        intensity: intensityToUse,
        promptHint,
      });

      const presetInfo = LOCAL_SYNTH_PRESETS.find((p) => p.id === styleToUse);
      setGeneratedUrl(rendered.dataUrl);

      const newItem: LibraryItem = {
        id: `music-${Date.now()}`,
        kind: "music",
        trackRole: "music",
        title:
          customTitle ||
          (presetInfo ? `${presetInfo.label} (${bpmToUse} BPM)` : "Local Synth Track"),
        subtitle: `${durationToUse}s Local Synth · ${textureToUse} · ${intensityToUse} · Unlimited Offline`,
        promptOrTranscript:
          promptHint.trim() || presetInfo?.description || "Procedural background score",
        tags: ["music", "background", "local-synth", styleToUse, textureToUse],
        createdAt: Date.now(),
        durationSec: rendered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: bpmToUse,
      };

      await onAddLibraryItem(newItem, rendered.dataUrl);
      setGeneratedItem(newItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to render local track.");
    } finally {
      setIsGenerating(false);
      setRenderStepLabel("");
    }
  };

  useEffect(() => {
    if (initialPrompt) {
      setPrompt(initialPrompt);
    }
    if (initialBpm) {
      setSynthBpm(Math.min(150, Math.max(60, initialBpm)));
    }
    if (autoGenerateTrigger > 0 && autoGenerateTrigger !== lastAutoTriggerRef.current) {
      lastAutoTriggerRef.current = autoGenerateTrigger;
      const inferredStyle = initialPrompt ? pickStyleFromPrompt(initialPrompt) : "reel-groove";
      const safeBpm = Math.min(150, Math.max(60, initialBpm || 96));
      setSynthStyle(inferredStyle);
      setSynthBpm(safeBpm);
      void renderLocalSynthTrack(
        inferredStyle,
        safeBpm,
        synthDurationSec,
        initialPrompt || "",
        instrumentTexture,
        grooveIntensity
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt, initialBpm, autoGenerateTrigger]);

  const handleAnalyzeReferenceMedia = async (file?: File) => {
    if (!file) return;
    if (file.size > 40 * 1024 * 1024) {
      setError("Please upload an MP3 / MP4 reference file under 40 MB.");
      return;
    }

    setIsAnalyzingRef(true);
    setError("");
    try {
      const { dataUrl } = await fileToBase64(file);
      const [decoded, refInfo] = await Promise.all([
        decodeAudioDataUrl(dataUrl),
        analyzeReferenceAudio(dataUrl).catch(() => null),
      ]);

      const est = estimateAudioEnergyOffline(decoded);
      const defaultTex =
        LOCAL_SYNTH_PRESETS.find((p) => p.id === est.suggestedStyle)?.defaultTexture || "rhodes";
      const hasSpeech =
        Boolean(refInfo && refInfo.analysis.speechDurationSec >= 1.2 && !refInfo.analysis.musicRiskWarning);

      let transcript = "";
      if (hasSpeech) {
        try {
          const wRes = await transcribeAudioLocalClient(dataUrl, { languageHint: "auto" });
          transcript = (wRes.text || "").trim();
        } catch {
          transcript = "";
        }
      }

      const bgPrompt = suggestBgMusicPromptOffline(
        transcript || file.name,
        `${est.suggestedStyle} ${est.suggestedIntensity}`
      );

      setSynthStyle(est.suggestedStyle);
      setInstrumentTexture(defaultTex);
      setGrooveIntensity(est.suggestedIntensity);
      setSynthBpm(est.estimatedBpm);
      setDuckingDb(hasSpeech ? -14 : -10);
      setPrompt(bgPrompt.prompt);

      if (transcript && !voiceScript.trim()) {
        setVoiceScript(transcript);
      }

      setExtractedRef({
        fileName: file.name,
        musicTitle: `${file.name.replace(/\.[^.]+$/, "")} Recreated BG`,
        detectedBpm: est.estimatedBpm,
        recommendedSynthStyle: est.suggestedStyle,
        instrumentTexture: defaultTex,
        intensity: est.suggestedIntensity,
        mood:
          est.suggestedIntensity === "punchy"
            ? "Energetic, Driving"
            : est.suggestedIntensity === "chill"
              ? "Warm, Laid-Back"
              : "Balanced Reel Groove",
        musicalSummary: `On-device acoustic scan matched ${est.estimatedBpm} BPM (${est.suggestedIntensity} intensity) with ${refInfo ? `${refInfo.analysis.speechDurationSec.toFixed(1)}s speech detected` : "instrumental energy"}. Zero API calls used.`,
        recommendedDuckingDb: hasSpeech ? -14 : -10,
        hasSpeech,
        transcript: transcript || undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not analyze reference file locally.");
    } finally {
      setIsAnalyzingRef(false);
    }
  };

  const handleRenderVoicePlusBg = async () => {
    if (!voiceScript.trim()) {
      setError("Enter a script to synthesize your cloned voiceover with BG music.");
      return;
    }
    if (!activeClonedVoice) {
      setError(
        "Create and lock a real cloned speaker in Voice Studio → True Voice Clone first (preset voices are never substituted)."
      );
      return;
    }

    setIsGenerating(true);
    setError("");

    try {
      setRenderStepLabel("1/3 Loading locked reference speaker audio...");
      const refUrl = await getAudioDataUrl(activeClonedVoice.referenceAudioId);
      if (!refUrl) {
        throw new Error(
          `Reference WAV for "${activeClonedVoice.name}" is missing from browser storage. Re-upload it in True Voice Clone.`
        );
      }

      const modelId: BrowserCloneModelId = isBrowserNativeModelId(activeClonedVoice.preferredModel)
        ? activeClonedVoice.preferredModel
        : localEngineConfig?.preferredModel && isBrowserNativeModelId(localEngineConfig.preferredModel)
          ? localEngineConfig.preferredModel
          : "browser-chatterbox-multilingual";

      setRenderStepLabel("2/3 Synthesizing true cloned voiceover in-browser...");
      const synth = await synthesizeBrowserCloneClient({
        modelId,
        text: voiceScript.trim(),
        language:
          activeClonedVoice.languageHint === "hi"
            ? "hi"
            : activeClonedVoice.languageHint === "en"
              ? "en"
              : "hinglish",
        referenceWavDataUrl: refUrl,
        exaggeration: 0.45,
      });

      const masteredVoice = await masterVoiceWav(synth.wavDataUrl, "reel-punch", {
        targetSampleRate: 48000,
        lufsTarget: -16,
      });
      const voiceBuffer = await decodeAudioDataUrl(masteredVoice.dataUrl);

      const matchedDuration = Math.min(90, Math.max(15, Math.ceil(voiceBuffer.duration + 3)));

      const bgRendered = await generateLocalUnderscoreWav({
        style: synthStyle,
        bpm: synthBpm,
        durationSec: matchedDuration,
        instrumentTexture,
        intensity: grooveIntensity,
        promptHint: prompt,
      });
      const bgBuffer = await decodeAudioDataUrl(bgRendered.dataUrl);

      setRenderStepLabel("3/3 Mixing cloned voice + BG bed with auto-ducking...");
      const mixed = await renderCombinedMixWav(voiceBuffer, bgBuffer, {
        voiceGain: 1.0,
        musicGain: 0.45,
        duckingDb,
        musicFadeInSec: 1.0,
        musicFadeOutSec: 2.0,
        musicOffsetSec: 0,
        loopMusic: true,
      });

      const bgPresetLabel =
        LOCAL_SYNTH_PRESETS.find((p) => p.id === synthStyle)?.label || "Recreated Groove";

      const bgItem: LibraryItem = {
        id: `music-bg-${Date.now()}`,
        kind: "music",
        trackRole: "music",
        title: extractedRef
          ? `${extractedRef.musicTitle} (${synthBpm} BPM)`
          : `${bgPresetLabel} (${synthBpm} BPM)`,
        subtitle: `${Math.round(bgRendered.durationSec)}s Local BG Bed · ${instrumentTexture}`,
        promptOrTranscript: prompt.trim() || bgPresetLabel,
        tags: ["music", "background", "recreated", synthStyle, instrumentTexture],
        createdAt: Date.now(),
        durationSec: bgRendered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: synthBpm,
      };
      await onAddLibraryItem(bgItem, bgRendered.dataUrl);

      const mixItem: LibraryItem = {
        id: `mix-ref-${Date.now() + 1}`,
        kind: "mix",
        trackRole: "voice-music-master",
        title: `${activeClonedVoice.name} + ${extractedRef ? extractedRef.musicTitle : bgPresetLabel}`,
        subtitle: `True Cloned Voice + Local BG · ${duckingDb} dB Duck`,
        promptOrTranscript: voiceScript.trim(),
        tags: ["mix", "true-clone", "music", "local-synth"],
        createdAt: Date.now(),
        durationSec: mixed.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        clonedVoiceId: activeClonedVoice.id,
        bpm: synthBpm,
      };
      await onAddLibraryItem(mixItem, mixed.dataUrl);

      setGeneratedUrl(mixed.dataUrl);
      setGeneratedItem(mixItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to render combined Voice + BG track.");
    } finally {
      setIsGenerating(false);
      setRenderStepLabel("");
    }
  };

  const handleGenerateMusic = async () => {
    if (includeVoiceover) {
      await handleRenderVoicePlusBg();
      return;
    }
    await renderLocalSynthTrack(
      synthStyle,
      synthBpm,
      synthDurationSec,
      prompt,
      instrumentTexture,
      grooveIntensity,
      extractedRef ? `${extractedRef.musicTitle} (${synthBpm} BPM)` : undefined
    );
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-zinc-200 pb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-zinc-950">
            Background Music Studio (100% Local Synth)
          </h1>
          <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
            Generate unlimited 48 kHz stereo background beds directly in your browser with carved vocal clarity, or blend a saved True Voice Clone with automatic speech ducking.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Composer */}
        <div className="lg:col-span-7 space-y-5">
          {/* Reference MP3/MP4 Local Extractor */}
          <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-950">
                  <AudioLines className="w-4 h-4 text-orange-600" />
                  Analyze Reference MP3 / MP4 (Local BPM &amp; Groove Scan)
                </div>
                <p className="text-xs text-zinc-500 mt-0.5">
                  Estimates tempo, groove texture, intensity, and optional Whisper transcript on-device — no uploads or API keys.
                </p>
              </div>

              <button
                type="button"
                disabled={isAnalyzingRef}
                onClick={() => refMediaInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                {isAnalyzingRef ? "Scanning Audio..." : "Upload Reference MP3 / MP4"}
              </button>
              <input
                ref={refMediaInputRef}
                type="file"
                accept="audio/*,video/mp4,video/webm,video/quicktime,.mp3,.mp4,.wav,.m4a,.ogg,.webm,.mov"
                className="hidden"
                onChange={(e) => {
                  void handleAnalyzeReferenceMedia(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </div>

            {extractedRef && (
              <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-zinc-950 truncate">
                    Extracted from {extractedRef.fileName}
                  </span>
                  <span className="font-mono text-[11px] text-zinc-600 tabular-nums shrink-0">
                    {extractedRef.detectedBpm} BPM · {extractedRef.instrumentTexture} · {extractedRef.intensity}
                  </span>
                </div>
                <p className="text-xs text-zinc-600 leading-relaxed">{extractedRef.musicalSummary}</p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-[11px]">
                  <div className="bg-white border border-zinc-200 rounded-md px-2.5 py-1.5">
                    <div className="text-zinc-400">Groove</div>
                    <div className="font-medium text-zinc-900 truncate">
                      {LOCAL_SYNTH_PRESETS.find((p) => p.id === extractedRef.recommendedSynthStyle)
                        ?.label || extractedRef.recommendedSynthStyle}
                    </div>
                  </div>
                  <div className="bg-white border border-zinc-200 rounded-md px-2.5 py-1.5">
                    <div className="text-zinc-400">Mood</div>
                    <div className="font-medium text-zinc-900 truncate">{extractedRef.mood}</div>
                  </div>
                  <div className="bg-white border border-zinc-200 rounded-md px-2.5 py-1.5">
                    <div className="text-zinc-400">Speech Duck</div>
                    <div className="font-mono font-medium text-zinc-900 tabular-nums">
                      {extractedRef.recommendedDuckingDb} dB
                    </div>
                  </div>
                  <div className="bg-white border border-zinc-200 rounded-md px-2.5 py-1.5">
                    <div className="text-zinc-400">Detected Type</div>
                    <div className="font-medium text-zinc-900 truncate">
                      {extractedRef.hasSpeech ? "Speech Present" : "Instrumental"}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
            <div className="space-y-4">
              <div>
                <div className="text-sm font-semibold text-zinc-950">
                  Procedural Stereo Synth Engine (Offline &amp; Unlimited)
                </div>
                <p className="text-xs text-zinc-500 mt-0.5">
                  Renders 48 kHz stereo beats &amp; chord beds directly in your browser with a carved vocal pocket so Hindi, Hinglish &amp; English speech stays crisp.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {LOCAL_SYNTH_PRESETS.map((preset) => {
                  const active = synthStyle === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        setSynthStyle(preset.id);
                        setSynthBpm(preset.defaultBpm);
                        setInstrumentTexture(preset.defaultTexture);
                      }}
                      className={`text-left p-3 rounded-lg border text-xs transition-colors cursor-pointer ${
                        active
                          ? "border-zinc-950 bg-zinc-950 text-white"
                          : "border-zinc-200 bg-zinc-50 text-zinc-800 hover:bg-zinc-100"
                      }`}
                    >
                      <div className="font-semibold">{preset.label}</div>
                      <div
                        className={`mt-1 line-clamp-2 ${
                          active ? "text-zinc-300" : "text-zinc-500"
                        }`}
                      >
                        {preset.description}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Texture & Intensity Selectors */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-zinc-100">
                <div>
                  <div className="text-xs text-zinc-600 mb-1.5">Instrument Texture</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {TEXTURE_OPTIONS.map((tex) => (
                      <button
                        key={tex.id}
                        type="button"
                        onClick={() => setInstrumentTexture(tex.id)}
                        className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                          instrumentTexture === tex.id
                            ? "border-zinc-950 bg-zinc-950 text-white"
                            : "border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100"
                        }`}
                      >
                        {tex.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="text-xs text-zinc-600 mb-1.5">Groove Intensity</div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {INTENSITY_OPTIONS.map((lvl) => (
                      <button
                        key={lvl.id}
                        type="button"
                        onClick={() => setGrooveIntensity(lvl.id)}
                        className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                          grooveIntensity === lvl.id
                            ? "border-zinc-950 bg-zinc-950 text-white"
                            : "border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100"
                        }`}
                      >
                        {lvl.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-zinc-100">
                <div>
                  <div className="flex justify-between text-xs mb-1.5">
                    <span className="text-zinc-600">Tempo</span>
                    <span className="font-mono font-medium text-zinc-950 tabular-nums">
                      {synthBpm} BPM
                    </span>
                  </div>
                  <input
                    type="range"
                    min={60}
                    max={150}
                    step={2}
                    value={synthBpm}
                    onChange={(e) => setSynthBpm(Number(e.target.value))}
                    className="studio-slider"
                  />
                </div>

                <div>
                  <label
                    htmlFor="local-synth-duration"
                    className="text-xs text-zinc-600 block mb-1.5"
                  >
                    {includeVoiceover ? "BG Track Length (Auto-Matched to Voice)" : "Track Length"}
                  </label>
                  <select
                    id="local-synth-duration"
                    disabled={includeVoiceover}
                    value={synthDurationSec}
                    onChange={(e) => setSynthDurationSec(Number(e.target.value))}
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 text-zinc-950 disabled:opacity-60 focus:outline-none focus:border-zinc-950"
                  >
                    <option value={15}>15 seconds (Short Reel Hook)</option>
                    <option value={30}>30 seconds (Standard Reel)</option>
                    <option value={60}>60 seconds (Full Reel / Intro)</option>
                    <option value={90}>90 seconds (Extended Loop)</option>
                  </select>
                </div>
              </div>

              {/* Optional True Cloned Voiceover + BG Combined Render */}
              <div className="pt-3 border-t border-zinc-100 space-y-3">
                <label className="flex items-start gap-3 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeVoiceover}
                    onChange={(e) => setIncludeVoiceover(e.target.checked)}
                    className="mt-0.5 accent-orange-600 w-4 h-4 cursor-pointer"
                  />
                  <div>
                    <div className="text-xs font-semibold text-zinc-950 flex items-center gap-1.5">
                      <Mic className="w-3.5 h-3.5 text-orange-600" />
                      Include Cloned Voiceover + Auto-Ducking in Render
                    </div>
                    <p className="text-xs text-zinc-500 mt-0.5">
                      Synthesizes your script locally with a saved True Voice Clone profile, mixes it over this BG bed, and exports one combined WAV / 320 kbps MP3 master.
                    </p>
                  </div>
                </label>

                {includeVoiceover && (
                  <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-4 space-y-3.5">
                    {clonedVoices.length === 0 ? (
                      <div className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2">
                        <span>
                          No saved cloned speaker found yet. Record or upload a reference voice in True Voice Clone first (preset voices are never substituted).
                        </span>
                        {onOpenTrueVoiceClone && (
                          <button
                            type="button"
                            onClick={onOpenTrueVoiceClone}
                            className="px-2.5 py-1.5 text-[11px] font-medium bg-zinc-950 text-white rounded-md cursor-pointer"
                          >
                            Open True Voice Clone
                          </button>
                        )}
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label
                              htmlFor="music-voice-profile"
                              className="text-xs text-zinc-600 block mb-1"
                            >
                              Saved Cloned Voice (Reference Locked)
                            </label>
                            <select
                              id="music-voice-profile"
                              value={activeClonedVoice?.id || ""}
                              onChange={(e) => setSelectedClonedVoiceId(e.target.value)}
                              className="w-full text-xs bg-white border border-zinc-200 rounded-lg px-2.5 py-2 text-zinc-950 focus:outline-none focus:border-zinc-950"
                            >
                              {clonedVoices.map((cv) => (
                                <option key={cv.id} value={cv.id}>
                                  {cv.name} ({cv.languageHint.toUpperCase()} · {cv.speechDurationSec.toFixed(1)}s)
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <div className="flex justify-between text-xs mb-1">
                              <span className="text-zinc-600">BG Speech Ducking</span>
                              <span className="font-mono font-medium text-zinc-950 tabular-nums">
                                {duckingDb} dB
                              </span>
                            </div>
                            <input
                              type="range"
                              min={-22}
                              max={-6}
                              step={1}
                              value={duckingDb}
                              onChange={(e) => setDuckingDb(Number(e.target.value))}
                              className="studio-slider mt-1.5"
                            />
                          </div>
                        </div>

                        <div>
                          <label
                            htmlFor="music-voice-script"
                            className="text-xs text-zinc-600 block mb-1"
                          >
                            Script (Hindi / English / Hinglish)
                          </label>
                          <textarea
                            id="music-voice-script"
                            rows={3}
                            value={voiceScript}
                            onChange={(e) => setVoiceScript(e.target.value)}
                            placeholder="Namaste dosto... Yeh narration aapki cloned voice aur recreated BG bed ke saath locally render hogi."
                            className="w-full text-xs text-zinc-900 bg-white border border-zinc-200 rounded-lg p-3 focus:outline-none focus:border-zinc-950 leading-relaxed resize-y"
                          />
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-zinc-100">
              <span className="text-xs text-zinc-500">
                Exports 48 kHz WAV &amp; 320 kbps MP3 locally · Unlimited offline renders
              </span>

              <button
                type="button"
                disabled={
                  isGenerating ||
                  (includeVoiceover && (!voiceScript.trim() || !activeClonedVoice))
                }
                onClick={handleGenerateMusic}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap ml-auto"
              >
                <Music className="w-4 h-4" />
                {isGenerating
                  ? renderStepLabel || "Rendering Audio..."
                  : includeVoiceover
                    ? "Render Cloned Voice + BG Track"
                    : "Generate Free BG Music"}
              </button>
            </div>
          </div>

          {error && (
            <div className="border border-red-200 bg-red-50 text-red-900 rounded-xl p-4 space-y-2 text-sm">
              <div className="font-semibold">Notice</div>
              <p className="text-red-800">{error}</p>
            </div>
          )}

          {generatedUrl && (
            <div className="space-y-4">
              <WaveformPlayer
                audioDataUrl={generatedUrl}
                title={generatedItem?.title || "Generated Background Music"}
                meta={generatedItem?.subtitle || "48 kHz Stereo"}
                downloadName={
                  generatedItem?.kind === "mix"
                    ? "sonance-voice-bg-master"
                    : "sonance-background-music"
                }
                accentColor="orange"
              />

              {generatedItem && (
                <div className="flex flex-wrap items-center gap-3">
                  {generatedItem.kind !== "mix" && latestVoiceItem && (
                    <button
                      type="button"
                      onClick={() => onSendToMixerPair(latestVoiceItem.id, generatedItem.id)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer"
                    >
                      <Layers className="w-4 h-4" />
                      Mix with &ldquo;{latestVoiceItem.title}&rdquo;
                    </button>
                  )}
                  {generatedItem.kind !== "mix" && (
                    <button
                      type="button"
                      onClick={() => onSendToMixerMusic(generatedItem.id)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                    >
                      <Sliders className="w-4 h-4" />
                      Load as BG Track in Mixer
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onUseInVoiceStudio(generatedItem, generatedUrl)}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer"
                  >
                    <Mic className="w-4 h-4" />
                    Use in Voice Studio
                  </button>
                  <button
                    type="button"
                    onClick={() => onSearchWithItem(generatedItem, generatedUrl)}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                  >
                    <Search className="w-4 h-4" />
                    Match Similar in Library
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Curated Mood Blueprints */}
        <div className="lg:col-span-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-zinc-950">Curated Mood Blueprints</h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Click any blueprint to immediately render a free stereo BG track in that mood.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-3">
            {STARTER_BLUEPRINTS.map((bp) => (
              <button
                key={bp.id}
                type="button"
                onClick={() => {
                  const style = pickStyleFromPrompt(bp.promptOrTranscript);
                  const bpm = bp.bpm || 96;
                  const tex =
                    LOCAL_SYNTH_PRESETS.find((p) => p.id === style)?.defaultTexture || "rhodes";
                  setPrompt(bp.promptOrTranscript);
                  setSynthStyle(style);
                  setInstrumentTexture(tex);
                  setSynthBpm(bpm);
                  if (!includeVoiceover) {
                    void renderLocalSynthTrack(
                      style,
                      bpm,
                      synthDurationSec,
                      bp.promptOrTranscript,
                      tex,
                      grooveIntensity
                    );
                  }
                }}
                className="w-full text-left border border-zinc-200 bg-white hover:border-zinc-400 rounded-xl p-3 flex items-center gap-3.5 transition-colors cursor-pointer group"
              >
                <div className="w-16 h-16 rounded-lg overflow-hidden bg-zinc-100 shrink-0 border border-zinc-200">
                  {bp.coverImage ? (
                    <img
                      src={bp.coverImage}
                      alt={bp.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-zinc-400">
                      <Music className="w-5 h-5" />
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-zinc-950 group-hover:text-orange-600 transition-colors truncate">
                    {bp.title}
                  </div>
                  <div className="text-xs text-zinc-500 mt-0.5 truncate">{bp.subtitle}</div>
                  <div className="text-xs text-zinc-600 mt-1 line-clamp-1">
                    {bp.mood}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
