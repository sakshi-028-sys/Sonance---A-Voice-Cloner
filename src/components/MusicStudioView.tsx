import { useEffect, useMemo, useRef, useState } from "react";
import {
  AudioLines,
  ImagePlus,
  Layers,
  Mic,
  Music,
  Search,
  Sliders,
  Upload,
  X,
} from "lucide-react";
import {
  HINGLISH_REEL_PRESETS,
  STARTER_BLUEPRINTS,
  type LibraryItem,
  type VoiceGender,
  type VoiceStyleProfile,
} from "../types/studio";
import {
  decodeAudioDataUrl,
  extractCompactWavForAnalysis,
  masterVoiceWav,
  renderCombinedMixWav,
} from "../utils/audioMixer";
import {
  estimateAudioEnergyOffline,
  generateLocalUnderscoreWav,
  LOCAL_SYNTH_PRESETS,
  pickStyleFromPrompt,
  type GrooveIntensity,
  type InstrumentTexture,
  type LocalSynthStyle,
} from "../utils/audioSynth";
import { fileToBase64 } from "../utils/audioStorage";
import { ApiResponseError, safeFetchJson } from "../utils/apiClient";
import { WaveformPlayer } from "./WaveformPlayer";

interface MusicStudioViewProps {
  initialPrompt?: string;
  initialBpm?: number;
  autoGenerateTrigger?: number;
  library: LibraryItem[];
  voiceProfiles: VoiceStyleProfile[];
  onSaveVoiceProfile: (profile: VoiceStyleProfile) => void;
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onSendToMixerMusic: (itemId: string) => void;
  onSendToMixerPair: (voiceId: string, musicId: string) => void;
  onSearchWithItem: (item: LibraryItem, audioDataUrl: string) => void;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
}

type MusicEngineMode = "local-synth" | "lyria-3-clip-preview" | "lyria-3-pro-preview";

interface ExtractedReferenceSummary {
  fileName: string;
  offlineFallback: boolean;
  musicTitle: string;
  detectedBpm: number;
  recommendedSynthStyle: LocalSynthStyle;
  instrumentTexture: InstrumentTexture;
  intensity: GrooveIntensity;
  mood: string;
  musicalSummary: string;
  recommendedDuckingDb: number;
  hasSpeech: boolean;
  voiceProfile?: VoiceStyleProfile;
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
  voiceProfiles,
  onSaveVoiceProfile,
  onAddLibraryItem,
  onSendToMixerMusic,
  onSendToMixerPair,
  onSearchWithItem,
  onUseInVoiceStudio,
}: MusicStudioViewProps) {
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const refMediaInputRef = useRef<HTMLInputElement | null>(null);
  const lastAutoTriggerRef = useRef<number>(0);

  const [prompt, setPrompt] = useState<string>(
    initialPrompt || STARTER_BLUEPRINTS[0].promptOrTranscript
  );
  const [engineMode, setEngineMode] = useState<MusicEngineMode>("local-synth");
  const [synthStyle, setSynthStyle] = useState<LocalSynthStyle>("reel-groove");
  const [instrumentTexture, setInstrumentTexture] = useState<InstrumentTexture>("rhodes");
  const [grooveIntensity, setGrooveIntensity] = useState<GrooveIntensity>("balanced");
  const [synthBpm, setSynthBpm] = useState<number>(initialBpm || 96);
  const [synthDurationSec, setSynthDurationSec] = useState<number>(30);

  // Reference MP3/MP4 Extractor state
  const [isAnalyzingRef, setIsAnalyzingRef] = useState(false);
  const [refNotice, setRefNotice] = useState("");
  const [extractedRef, setExtractedRef] = useState<ExtractedReferenceSummary | null>(null);

  const allVoiceProfiles = useMemo(
    () => [...voiceProfiles, ...HINGLISH_REEL_PRESETS],
    [voiceProfiles]
  );

  // Optional Combined Voice + Recreated BG Music Render state
  const [includeVoiceover, setIncludeVoiceover] = useState(false);
  const [voiceGenderFilter, setVoiceGenderFilter] = useState<"All" | VoiceGender>("All");
  const [selectedVoiceProfileId, setSelectedVoiceProfileId] = useState<string>(
    allVoiceProfiles[0]?.id || ""
  );
  const [voiceScript, setVoiceScript] = useState<string>("");
  const [qualityTier, setQualityTier] = useState<
    "auto" | "studio-expressive" | "live-studio" | "neural-instant"
  >("auto");
  const [duckingDb, setDuckingDb] = useState<number>(-14);

  const [refImagePreview, setRefImagePreview] = useState<string>("");
  const [refImageBase64, setRefImageBase64] = useState<string>("");
  const [refImageMime, setRefImageMime] = useState<string>("");

  const [isGenerating, setIsGenerating] = useState(false);
  const [renderStepLabel, setRenderStepLabel] = useState("");
  const [error, setError] = useState("");
  const [requiresPaidKey, setRequiresPaidKey] = useState(false);

  const [generatedUrl, setGeneratedUrl] = useState("");
  const [generatedLyrics, setGeneratedLyrics] = useState("");
  const [generatedItem, setGeneratedItem] = useState<LibraryItem | null>(null);

  const filteredVoiceProfiles = useMemo(() => {
    if (voiceGenderFilter === "All") return allVoiceProfiles;
    return allVoiceProfiles.filter((p) => (p.gender || "Male") === voiceGenderFilter);
  }, [allVoiceProfiles, voiceGenderFilter]);

  useEffect(() => {
    if (
      filteredVoiceProfiles.length > 0 &&
      !filteredVoiceProfiles.some((p) => p.id === selectedVoiceProfileId)
    ) {
      setSelectedVoiceProfileId(filteredVoiceProfiles[0].id);
    }
  }, [filteredVoiceProfiles, selectedVoiceProfileId]);

  const activeVoiceProfile = useMemo(
    () =>
      allVoiceProfiles.find((p) => p.id === selectedVoiceProfileId) ||
      filteredVoiceProfiles[0] ||
      allVoiceProfiles[0],
    [allVoiceProfiles, filteredVoiceProfiles, selectedVoiceProfileId]
  );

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
    setRequiresPaidKey(false);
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
      setGeneratedLyrics("");

      const newItem: LibraryItem = {
        id: `music-${Date.now()}`,
        kind: "music",
        title:
          customTitle ||
          (presetInfo ? `${presetInfo.label} (${bpmToUse} BPM)` : "Local Synth Track"),
        subtitle: `${durationToUse}s Local Synth · ${textureToUse} · ${intensityToUse} · Unlimited Free`,
        promptOrTranscript:
          promptHint.trim() || presetInfo?.description || "Procedural background score",
        tags: ["music", "background", "local-synth", styleToUse, textureToUse],
        createdAt: Date.now(),
        durationSec: rendered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: bpmToUse,
        embedding: [],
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
      setEngineMode("local-synth");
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
    if (file.size > 24 * 1024 * 1024) {
      setError("Please upload an MP3 / MP4 reference file under 24 MB.");
      return;
    }

    setIsAnalyzingRef(true);
    setError("");
    setRefNotice("");

    let dataUrl = "";
    try {
      const encoded = await fileToBase64(file);
      dataUrl = encoded.dataUrl;

      let payloadBase64 = encoded.base64;
      let payloadMime = file.type || "audio/mpeg";
      const compact = await extractCompactWavForAnalysis(dataUrl, 30);
      if (compact) {
        payloadBase64 = compact.base64;
        payloadMime = compact.mimeType;
      } else if (payloadBase64.length > 15 * 1024 * 1024) {
        throw new Error("Reference media exceeds live upload size limit.");
      }

      const data = await safeFetchJson<{
        music: Record<string, any>;
        voice?: Record<string, any>;
      }>("/api/music/analyze-reference", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mediaBase64: payloadBase64,
          mimeType: payloadMime,
          fileName: file.name,
        }),
      });

      const m = data.music;
      const v = data.voice;

      const style = m.recommendedSynthStyle as LocalSynthStyle;
      const texture = m.instrumentTexture as InstrumentTexture;
      const intensity = m.intensity as GrooveIntensity;
      const bpm = Number(m.detectedBpm) || 96;
      const duck = Number(m.recommendedDuckingDb) || -14;

      setEngineMode("local-synth");
      setSynthStyle(style);
      setInstrumentTexture(texture);
      setGrooveIntensity(intensity);
      setSynthBpm(bpm);
      setDuckingDb(duck);
      if (m.bgMusicPrompt) {
        setPrompt(m.bgMusicPrompt);
      }

      let savedVoice: VoiceStyleProfile | undefined;
      if (v && v.hasSpeech) {
        savedVoice = {
          id: `ref-voice-${Date.now()}`,
          name: v.profileName || `${file.name.replace(/\.[^.]+$/, "")} Reference Voice`,
          gender: v.gender === "Female" ? "Female" : "Male",
          sourceFileName: file.name,
          sourceMimeType: file.type || "audio/mpeg",
          closestPrebuiltVoice: v.closestPrebuiltVoice || "Puck",
          languageMix: v.languageMix || "Hinglish (Hindi + English)",
          accentAndTimbre: v.accentAndTimbre || "",
          voiceDesignStyle: v.voiceDesignStyle || "",
          hookVoiceDesignStyle: v.hookVoiceDesignStyle || v.voiceDesignStyle || "",
          bodyVoiceDesignStyle: v.bodyVoiceDesignStyle || v.voiceDesignStyle || "",
          punchlineVoiceDesignStyle: v.punchlineVoiceDesignStyle || v.voiceDesignStyle || "",
          toneSummary: v.toneSummary || "",
          energyLevel: v.energyLevel || "High-Energy",
          openingHookPattern: v.openingHookPattern || "",
          vocalPressureArc: v.vocalPressureArc || "",
          pressurePoints: v.pressurePoints || "",
          expressionAndSarcasm: v.expressionAndSarcasm || "",
          pauseAndRhythmPattern: v.pauseAndRhythmPattern || "",
          punchlineImpact: v.punchlineImpact || "",
          wordClarityNotes: v.wordClarityNotes || "",
          recommendedMasteringPreset: "reel-punch",
          speechRateWpm: Number(v.speechRateWpm) || 156,
          referenceTranscript: v.referenceTranscript || "",
          createdAt: Date.now(),
        };
        onSaveVoiceProfile(savedVoice);
        setVoiceGenderFilter("All");
        setSelectedVoiceProfileId(savedVoice.id);
        setIncludeVoiceover(true);
        if (!voiceScript.trim() && savedVoice.referenceTranscript) {
          setVoiceScript(savedVoice.referenceTranscript);
        }
      }

      setExtractedRef({
        fileName: file.name,
        offlineFallback: false,
        musicTitle: m.musicTitle || `${file.name} Recreated BG`,
        detectedBpm: bpm,
        recommendedSynthStyle: style,
        instrumentTexture: texture,
        intensity,
        mood: m.mood || "Rhythmic",
        musicalSummary: m.musicalSummary || "",
        recommendedDuckingDb: duck,
        hasSpeech: Boolean(v?.hasSpeech),
        voiceProfile: savedVoice,
      });
    } catch (err) {
      // Zero-quota client-side acoustic fallback if cloud AI is rate-limited
      try {
        if (!dataUrl) throw err;
        const decoded = await decodeAudioDataUrl(dataUrl);
        const est = estimateAudioEnergyOffline(decoded);
        const defaultTex =
          LOCAL_SYNTH_PRESETS.find((p) => p.id === est.suggestedStyle)?.defaultTexture || "rhodes";

        setEngineMode("local-synth");
        setSynthStyle(est.suggestedStyle);
        setInstrumentTexture(defaultTex);
        setGrooveIntensity(est.suggestedIntensity);
        setSynthBpm(est.estimatedBpm);

        setExtractedRef({
          fileName: file.name,
          offlineFallback: true,
          musicTitle: `${file.name.replace(/\.[^.]+$/, "")} Groove Match`,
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
          musicalSummary: `Offline waveform estimation matched ${est.estimatedBpm} BPM (${est.suggestedIntensity} energy) from your reference audio.`,
          recommendedDuckingDb: -14,
          hasSpeech: false,
        });
        setRefNotice(
          "Cloud AI rate limit reached — applied offline acoustic BPM & groove estimation instead (unlimited free)."
        );
      } catch {
        setError(err instanceof Error ? err.message : "Could not analyze reference file.");
      }
    } finally {
      setIsAnalyzingRef(false);
    }
  };

  const handleImagePick = async (file?: File) => {
    if (!file) return;
    const { base64, dataUrl } = await fileToBase64(file);
    setRefImagePreview(dataUrl);
    setRefImageBase64(base64);
    setRefImageMime(file.type || "image/jpeg");
  };

  const handleRenderVoicePlusBg = async () => {
    if (!voiceScript.trim()) {
      setError("Enter a script to synthesize the reference-style voiceover with BG music.");
      return;
    }
    if (!activeVoiceProfile) {
      setError("Select a voice style profile first.");
      return;
    }

    setIsGenerating(true);
    setError("");
    setRequiresPaidKey(false);

    try {
      setRenderStepLabel("1/3 Synthesizing reference-style voiceover...");
      const voiceData = await safeFetchJson<{ audioDataUrl: string }>("/api/voice/clone-generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          script: voiceScript,
          voiceName: activeVoiceProfile.closestPrebuiltVoice,
          languageCode: activeVoiceProfile.languageCode || "auto",
          accentAndTimbre: activeVoiceProfile.accentAndTimbre || "",
          voiceDesignStyle: activeVoiceProfile.voiceDesignStyle,
          hookVoiceDesignStyle: activeVoiceProfile.hookVoiceDesignStyle,
          bodyVoiceDesignStyle: activeVoiceProfile.bodyVoiceDesignStyle,
          punchlineVoiceDesignStyle: activeVoiceProfile.punchlineVoiceDesignStyle,
          languageMix: activeVoiceProfile.languageMix,
          toneSummary: activeVoiceProfile.toneSummary,
          openingHookPattern: activeVoiceProfile.openingHookPattern,
          vocalPressureArc: activeVoiceProfile.vocalPressureArc,
          pressurePoints: activeVoiceProfile.pressurePoints,
          expressionAndSarcasm: activeVoiceProfile.expressionAndSarcasm,
          pauseAndRhythmPattern: activeVoiceProfile.pauseAndRhythmPattern,
          punchlineImpact: activeVoiceProfile.punchlineImpact,
          wordClarityNotes: activeVoiceProfile.wordClarityNotes,
          speechRateWpm: activeVoiceProfile.speechRateWpm || 156,
          pitchCalibrationSemitones: activeVoiceProfile.pitchCalibrationSemitones || 0,
          matchCadence: true,
          qualityTier,
        }),
      });

      setRenderStepLabel("2/3 Mastering 48 kHz voice & recreating matched BG music...");
      const masteredVoice = await masterVoiceWav(
        voiceData.audioDataUrl,
        activeVoiceProfile.recommendedMasteringPreset || "reel-punch",
        {
          rateCalibration: activeVoiceProfile.rateCalibration || 1.0,
          pitchSemitones: activeVoiceProfile.pitchCalibrationSemitones || 0,
          spectralMatch: activeVoiceProfile.spectralTilt,
        }
      );
      const voiceBuffer = await decodeAudioDataUrl(masteredVoice.dataUrl);

      const matchedDuration = Math.min(
        90,
        Math.max(15, Math.ceil(voiceBuffer.duration + 3))
      );

      const bgRendered = await generateLocalUnderscoreWav({
        style: synthStyle,
        bpm: synthBpm,
        durationSec: matchedDuration,
        instrumentTexture,
        intensity: grooveIntensity,
        promptHint: prompt,
      });
      const bgBuffer = await decodeAudioDataUrl(bgRendered.dataUrl);

      setRenderStepLabel("3/3 Mixing voice + recreated BG music with speech ducking...");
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
        title: extractedRef
          ? `${extractedRef.musicTitle} (${synthBpm} BPM)`
          : `${bgPresetLabel} (${synthBpm} BPM)`,
        subtitle: `${Math.round(bgRendered.durationSec)}s Recreated BG Bed · ${instrumentTexture}`,
        promptOrTranscript: prompt.trim() || bgPresetLabel,
        tags: ["music", "background", "recreated", synthStyle, instrumentTexture],
        createdAt: Date.now(),
        durationSec: bgRendered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: synthBpm,
        embedding: [],
      };
      await onAddLibraryItem(bgItem, bgRendered.dataUrl);

      const mixItem: LibraryItem = {
        id: `mix-ref-${Date.now() + 1}`,
        kind: "mix",
        title: `${activeVoiceProfile.name} + ${extractedRef ? extractedRef.musicTitle : bgPresetLabel}`,
        subtitle: `Reference Voice (${activeVoiceProfile.gender}) + Recreated BG · ${duckingDb} dB Duck`,
        promptOrTranscript: voiceScript.trim(),
        tags: ["mix", "voice", "music", "recreated", activeVoiceProfile.gender.toLowerCase()],
        createdAt: Date.now(),
        durationSec: mixed.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        bpm: synthBpm,
        embedding: [],
      };
      await onAddLibraryItem(mixItem, mixed.dataUrl);

      setGeneratedUrl(mixed.dataUrl);
      setGeneratedLyrics("");
      setGeneratedItem(mixItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to render combined Voice + BG track.");
    } finally {
      setIsGenerating(false);
      setRenderStepLabel("");
    }
  };

  const handleGenerateMusic = async () => {
    if (engineMode === "local-synth" && includeVoiceover) {
      await handleRenderVoicePlusBg();
      return;
    }

    if (!prompt.trim() && engineMode !== "local-synth") return;

    if (engineMode === "local-synth") {
      await renderLocalSynthTrack(
        synthStyle,
        synthBpm,
        synthDurationSec,
        prompt,
        instrumentTexture,
        grooveIntensity,
        extractedRef ? `${extractedRef.musicTitle} (${synthBpm} BPM)` : undefined
      );
      return;
    }

    setIsGenerating(true);
    setRenderStepLabel("Generating Lyria Track...");
    setError("");
    setRequiresPaidKey(false);

    try {
      const data = await safeFetchJson<{
        audioDataUrl: string;
        lyrics?: string;
        mimeType?: string;
        embedding?: number[];
      }>("/api/music/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt,
          model: engineMode,
          ...(refImageBase64 ? { imageBase64: refImageBase64, imageMimeType: refImageMime } : {}),
        }),
      });

      setGeneratedUrl(data.audioDataUrl);
      setGeneratedLyrics(data.lyrics || "");

      let durationSec = engineMode === "lyria-3-clip-preview" ? 30 : 0;
      try {
        const buf = await decodeAudioDataUrl(data.audioDataUrl);
        durationSec = buf.duration;
      } catch {
        // Fallback
      }

      const newItem: LibraryItem = {
        id: `music-${Date.now()}`,
        kind: "music",
        title: prompt.trim().split(",")[0].slice(0, 48) || "Generated Background Music",
        subtitle: `${engineMode === "lyria-3-clip-preview" ? "30s Clip" : "Full Track"} · MP3`,
        promptOrTranscript: prompt.trim(),
        tags: ["music", "background", "lyria", engineMode === "lyria-3-clip-preview" ? "30s" : "full"],
        createdAt: Date.now(),
        durationSec,
        mimeType: data.mimeType || "audio/mpeg",
        hasAudio: true,
        bpm: initialBpm,
        embedding: data.embedding || [],
      };

      await onAddLibraryItem(newItem, data.audioDataUrl);
      setGeneratedItem(newItem);
    } catch (err) {
      if (err instanceof ApiResponseError && err.requiresPaidKey) {
        setRequiresPaidKey(true);
      }
      setError(err instanceof Error ? err.message : "Failed to generate music.");
    } finally {
      setIsGenerating(false);
      setRenderStepLabel("");
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-zinc-200 pb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-zinc-950">
            Background Music Studio
          </h1>
          <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
            Upload a reference MP3/MP4 to extract and recreate its BG beat and vocal style, or compose unlimited stereo BG music offline and optionally blend a matching reference-style voiceover in one render.
          </p>
        </div>

        <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-zinc-100 rounded-lg shrink-0">
          <button
            type="button"
            onClick={() => setEngineMode("local-synth")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              engineMode === "local-synth"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Local Synth (Unlimited Free)
          </button>
          <button
            type="button"
            onClick={() => setEngineMode("lyria-3-clip-preview")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              engineMode === "lyria-3-clip-preview"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            30s Clip (Lyria Paid Key)
          </button>
          <button
            type="button"
            onClick={() => setEngineMode("lyria-3-pro-preview")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              engineMode === "lyria-3-pro-preview"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Full Track (Lyria Pro)
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Composer */}
        <div className="lg:col-span-7 space-y-5">
          {/* Reference MP3/MP4 Extractor */}
          <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-950">
                  <AudioLines className="w-4 h-4 text-orange-600" />
                  Analyze Reference MP3 / MP4 (BG Beat + Voice Style)
                </div>
                <p className="text-xs text-zinc-500 mt-0.5">
                  Extracts tempo, groove texture, intensity, and any spoken voice DNA so you can recreate the BG track alone or with matching voiceover.
                </p>
              </div>

              <button
                type="button"
                disabled={isAnalyzingRef}
                onClick={() => refMediaInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                {isAnalyzingRef ? "Analyzing Reference..." : "Upload Reference MP3 / MP4"}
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

            {refNotice && (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {refNotice}
              </div>
            )}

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

                {extractedRef.musicalSummary && (
                  <p className="text-xs text-zinc-600 leading-relaxed">
                    {extractedRef.musicalSummary}
                  </p>
                )}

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
                    <div className="text-zinc-400">Reference Voice</div>
                    <div className="font-medium text-zinc-900 truncate">
                      {extractedRef.hasSpeech && extractedRef.voiceProfile
                        ? `${extractedRef.voiceProfile.gender} (${extractedRef.voiceProfile.closestPrebuiltVoice})`
                        : "Instrumental"}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
            {engineMode === "local-synth" ? (
              <div className="space-y-4">
                <div>
                  <div className="text-sm font-semibold text-zinc-950">
                    Local Procedural Synth Engine (Zero API Limit)
                  </div>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Renders 48 kHz stereo beats & chord beds directly in your browser with a carved vocal pocket so Hinglish/English speech stays crystal clear.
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

                {/* Optional Reference-Style Voiceover + BG Combined Render */}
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
                        Include Reference-Style Voiceover + Auto-Ducking in Render
                      </div>
                      <p className="text-xs text-zinc-500 mt-0.5">
                        Synthesizes your script in the extracted reference voice style (or any Male/Female Reel preset), recreates the BG beat, and exports one combined WAV / 320 kbps MP3 master.
                      </p>
                    </div>
                  </label>

                  {includeVoiceover && (
                    <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-4 space-y-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1 bg-white border border-zinc-200 rounded-md p-0.5">
                          {(["All", "Male", "Female"] as const).map((g) => (
                            <button
                              key={g}
                              type="button"
                              onClick={() => setVoiceGenderFilter(g)}
                              className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                                voiceGenderFilter === g
                                  ? "bg-zinc-950 text-white"
                                  : "text-zinc-600 hover:text-zinc-950"
                              }`}
                            >
                              {g}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-zinc-500">Voice Engine:</span>
                          <select
                            aria-label="TTS quality tier"
                            value={qualityTier}
                            onChange={(e) =>
                              setQualityTier(
                                e.target.value as
                                  | "auto"
                                  | "studio-expressive"
                                  | "live-studio"
                                  | "neural-instant"
                              )
                            }
                            className="text-[11px] bg-white border border-zinc-200 rounded-md px-2 py-1 text-zinc-900 focus:outline-none"
                          >
                            <option value="auto">Auto (4-Engine Unlimited Cascade)</option>
                            <option value="live-studio">Gemini 4 Live Studio (Flagship)</option>
                            <option value="studio-expressive">Gemini 3.8 Live Studio</option>
                            <option value="neural-instant">Instant Neural HD (Unlimited Backup)</option>
                          </select>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor="music-voice-profile"
                            className="text-xs text-zinc-600 block mb-1"
                          >
                            Voice Style Profile
                          </label>
                          <select
                            id="music-voice-profile"
                            value={activeVoiceProfile?.id || ""}
                            onChange={(e) => setSelectedVoiceProfileId(e.target.value)}
                            className="w-full text-xs bg-white border border-zinc-200 rounded-lg px-2.5 py-2 text-zinc-950 focus:outline-none focus:border-zinc-950"
                          >
                            {filteredVoiceProfiles.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} ({p.gender} · {p.closestPrebuiltVoice})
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
                          Script (Hindi / English / Hinglish — spoken 100% verbatim)
                        </label>
                        <textarea
                          id="music-voice-script"
                          rows={3}
                          value={voiceScript}
                          onChange={(e) => setVoiceScript(e.target.value)}
                          placeholder="Bhai ek second ruko... Yeh script aapke reference voice style aur recreated BG music ke saath blend hogi!"
                          className="w-full text-xs text-zinc-900 bg-white border border-zinc-200 rounded-lg p-3 focus:outline-none focus:border-zinc-950 leading-relaxed resize-y"
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-4">
                  <label htmlFor="music-prompt" className="text-sm font-semibold text-zinc-950">
                    Musical Direction & Instrumentation
                  </label>
                  {initialBpm ? (
                    <span className="font-mono text-xs text-zinc-500 tabular-nums">
                      Target ~{initialBpm} BPM
                    </span>
                  ) : null}
                </div>

                <textarea
                  id="music-prompt"
                  rows={5}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Describe instruments, tempo, mood, and mix spacing..."
                  className="w-full text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-3.5 focus:outline-none focus:border-zinc-950 leading-relaxed resize-y"
                />
              </>
            )}

            <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-zinc-100">
              {engineMode !== "local-synth" ? (
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                  >
                    <ImagePlus className="w-4 h-4" />
                    {refImagePreview ? "Change Mood Image" : "Add Mood Image (Optional)"}
                  </button>
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      void handleImagePick(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />

                  {refImagePreview && (
                    <div className="flex items-center gap-2">
                      <img
                        src={refImagePreview}
                        alt="Mood reference"
                        referrerPolicy="no-referrer"
                        className="w-9 h-9 rounded-md object-cover border border-zinc-200"
                      />
                      <button
                        type="button"
                        aria-label="Remove reference image"
                        onClick={() => {
                          setRefImagePreview("");
                          setRefImageBase64("");
                          setRefImageMime("");
                        }}
                        className="p-1 text-zinc-400 hover:text-zinc-900 cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <span className="text-xs text-zinc-500">
                  Exports 48 kHz WAV & 320 kbps MP3 locally · Unlimited renders
                </span>
              )}

              <button
                type="button"
                disabled={
                  isGenerating ||
                  (engineMode !== "local-synth" && !prompt.trim()) ||
                  (engineMode === "local-synth" && includeVoiceover && !voiceScript.trim())
                }
                onClick={handleGenerateMusic}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap ml-auto"
              >
                <Music className="w-4 h-4" />
                {isGenerating
                  ? renderStepLabel || "Rendering Audio..."
                  : engineMode === "local-synth"
                    ? includeVoiceover
                      ? "Render Voice + Recreated BG Track"
                      : "Generate Free BG Music"
                    : "Generate Lyria Track"}
              </button>
            </div>
          </div>

          {error && (
            <div className="border border-red-200 bg-red-50 text-red-900 rounded-xl p-4 space-y-2 text-sm">
              <div className="font-semibold">
                {requiresPaidKey ? "Billing-Enabled API Key Required for Lyria" : "Generation Notice"}
              </div>
              <p className="text-red-800">{error}</p>
              <div className="flex flex-wrap gap-2">
                {requiresPaidKey && (
                  <button
                    type="button"
                    onClick={() => {
                      setEngineMode("local-synth");
                      setError("");
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                  >
                    Switch to Unlimited Local Synth Engine
                  </button>
                )}
                {includeVoiceover && engineMode === "local-synth" && (
                  <button
                    type="button"
                    onClick={() => {
                      setIncludeVoiceover(false);
                      setError("");
                      void renderLocalSynthTrack(
                        synthStyle,
                        synthBpm,
                        synthDurationSec,
                        prompt,
                        instrumentTexture,
                        grooveIntensity,
                        extractedRef ? `${extractedRef.musicTitle} (${synthBpm} BPM)` : undefined
                      );
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                  >
                    Render BG Music Only (Unlimited Offline)
                  </button>
                )}
              </div>
            </div>
          )}

          {generatedUrl && (
            <div className="space-y-4">
              <WaveformPlayer
                audioDataUrl={generatedUrl}
                title={generatedItem?.title || "Generated Background Music"}
                meta={generatedItem?.subtitle || "48 kHz Stereo"}
                downloadName={generatedItem?.kind === "mix" ? "sonance-voice-bg-master" : "sonance-background-music"}
                accentColor="orange"
              />

              {generatedLyrics && (
                <div className="border border-zinc-200 bg-white rounded-xl p-4">
                  <div className="text-xs font-medium text-zinc-500 mb-1.5">
                    Track Notes & Lyrics
                  </div>
                  <p className="text-sm text-zinc-700 whitespace-pre-wrap leading-relaxed">
                    {generatedLyrics}
                  </p>
                </div>
              )}

              {generatedItem && (
                <div className="flex flex-wrap items-center gap-3">
                  {generatedItem.kind !== "mix" && latestVoiceItem && (
                    <button
                      type="button"
                      onClick={() => onSendToMixerPair(latestVoiceItem.id, generatedItem.id)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer"
                    >
                      <Layers className="w-4 h-4" />
                      Mix with "{latestVoiceItem.title}"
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
                    setEngineMode("local-synth");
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
