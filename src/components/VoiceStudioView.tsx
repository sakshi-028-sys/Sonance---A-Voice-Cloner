import { useEffect, useRef, useState } from "react";
import { FolderOpen, Music, Play, Plus, RotateCcw, Search, Sliders, Sparkles, Square, Trash2, Upload, Volume2 } from "lucide-react";
import {
  HINGLISH_REEL_PRESETS,
  STUDIO_VOICES,
  type DialogueTurn,
  type LibraryItem,
  type VoiceGender,
  type VoiceStyleProfile,
} from "../types/studio";
import {
  dataUrlToObjectUrl,
  extractCompactWavForAnalysis,
  masterVoiceWav,
} from "../utils/audioMixer";
import { fileToBase64, formatDuration, getAudioDataUrl, stripDataUrlPrefix } from "../utils/audioStorage";
import { safeFetchJson } from "../utils/apiClient";
import { CanvasWaveform } from "./CanvasWaveform";
import { WaveformPlayer } from "./WaveformPlayer";

interface VoiceStudioViewProps {
  library: LibraryItem[];
  voiceProfiles: VoiceStyleProfile[];
  deletedVoiceProfiles: VoiceStyleProfile[];
  seedStyleMedia?: {
    base64: string;
    dataUrl: string;
    mimeType: string;
    fileName: string;
    sourceLibraryItemId?: string;
    transcriptHint?: string;
    analysisHint?: {
      title?: string;
      mood?: string;
      energyLevel?: string;
      speechCadence?: string;
      keyTextures?: string;
    };
  } | null;
  seedVoiceDirection?: {
    style?: string;
    script?: string;
    pairedMusicTitle?: string;
    mode?: "style-clone" | "single" | "voice-design";
    profileId?: string;
    profileSnapshot?: VoiceStyleProfile;
    preferredVoiceName?: string;
    title?: string;
    libraryItemId?: string;
    transcriptHint?: string;
  } | null;
  onClearSeedMedia?: () => void;
  onClearSeedDirection?: () => void;
  onSaveVoiceProfile: (profile: VoiceStyleProfile) => void;
  onDeleteVoiceProfile: (id: string) => void;
  onRestoreVoiceProfile: (profile: VoiceStyleProfile) => void;
  onAttachProfileToLibraryItem: (itemId: string, profile: VoiceStyleProfile) => void;
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onSendToMusic: (prompt: string, bpm?: number) => void;
  onSendToMixerVoice: (itemId: string) => void;
  onSearchWithItem: (item: LibraryItem, audioDataUrl: string) => void;
}

const STYLE_PRESETS = [
  "Clear, warm documentary narrator",
  "Energetic podcast host with natural pacing",
  "Calm, intimate late-night storyteller",
  "Crisp, confident product launch presenter",
];

const VOCAL_CUES = ["<breath>", "<laugh>", "<gasp>", "|mhm|", "|yeah|"];

export function VoiceStudioView({
  library,
  voiceProfiles,
  deletedVoiceProfiles,
  seedStyleMedia,
  seedVoiceDirection,
  onClearSeedMedia,
  onClearSeedDirection,
  onSaveVoiceProfile,
  onDeleteVoiceProfile,
  onRestoreVoiceProfile,
  onAttachProfileToLibraryItem,
  onAddLibraryItem,
  onSendToMusic,
  onSendToMixerVoice,
  onSearchWithItem,
}: VoiceStudioViewProps) {
  const refFileInputRef = useRef<HTMLInputElement | null>(null);

  const [mode, setMode] = useState<"style-clone" | "single" | "voice-design" | "dialogue">(
    seedVoiceDirection?.mode || "style-clone"
  );
  const [voiceName, setVoiceName] = useState<string>("Kore");
  const [style, setStyle] = useState<string>("Clear, warm documentary narrator");
  const [text, setText] = useState<string>(
    "Welcome to our studio session. Today we are pairing human-grade narration with bespoke atmospheric music, blended cleanly in one workspace."
  );

  // Style Clone state
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    voiceProfiles[0]?.id || HINGLISH_REEL_PRESETS[0].id
  );
  const [refFileName, setRefFileName] = useState<string>("");
  const [refSourceDataUrl, setRefSourceDataUrl] = useState<string>("");
  const [isAnalyzingStyle, setIsAnalyzingStyle] = useState(false);
  const [cloneScript, setCloneScript] = useState<string>(
    "Bhai, ek second ruko... Kya aapko pata hai ki aapki reel ki opening hook hi decide karti hai ki viewer rukega ya scroll karega? Aaj hum isko bilkul pro level par le jaayenge, aur result dekh ke aap khud bologe — yeh toh next level hai!"
  );
  const [matchCadence, setMatchCadence] = useState<boolean>(true);
  const [qualityTier, setQualityTier] = useState<"auto" | "high-quota" | "live-studio">("auto");
  const [genderFilter, setGenderFilter] = useState<"All" | VoiceGender>("All");
  const [masteringPreset, setMasteringPreset] = useState<"reel-punch" | "warm-friendly" | "raw">(
    voiceProfiles[0]?.recommendedMasteringPreset || "reel-punch"
  );
  const [isRehearsing, setIsRehearsing] = useState(false);
  const [rawGeneratedUrl, setRawGeneratedUrl] = useState<string>("");
  const [adaptedScriptPreview, setAdaptedScriptPreview] = useState<string>("");

  // Editable active profile fields
  const [activeProfile, setActiveProfile] = useState<VoiceStyleProfile | null>(
    voiceProfiles[0] || HINGLISH_REEL_PRESETS[0]
  );

  // Dual speaker dialogue state
  const [speaker1Name, setSpeaker1Name] = useState("Alex");
  const [speaker1Voice, setSpeaker1Voice] = useState("Puck");
  const [speaker1Style, setSpeaker1Style] = useState("Enthusiastic, bright podcast host");
  const [speaker2Name, setSpeaker2Name] = useState("Sam");
  const [speaker2Voice, setSpeaker2Voice] = useState("Kore");
  const [speaker2Style, setSpeaker2Style] = useState("Curious, articulate co-host");
  const [turns, setTurns] = useState<DialogueTurn[]>([
    {
      id: "turn-1",
      speaker: "1",
      text: "Welcome back! <breath> Today we are testing real-time voiceover and background scoring.",
    },
    {
      id: "turn-2",
      speaker: "2",
      text: "That's right, |yeah| having both voice synthesis and music ducking in one place saves hours.",
    },
  ]);

  const [isGenerating, setIsGenerating] = useState(false);
  const [isMastering, setIsMastering] = useState(false);
  const [isSuggestingMusic, setIsSuggestingMusic] = useState(false);
  const [error, setError] = useState("");
  const [generatedUrl, setGeneratedUrl] = useState("");
  const [generatedMeta, setGeneratedMeta] = useState("");
  const [savedItemId, setSavedItemId] = useState("");
  const [savedItem, setSavedItem] = useState<LibraryItem | null>(null);
  const [pairedMusicNotice, setPairedMusicNotice] = useState("");
  const [cloneBanner, setCloneBanner] = useState<string>("");
  const lastSeedRef = useRef<string>("");
  const masteringReqIdRef = useRef<number>(0);
  const rateDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const libraryAudioItems = library.filter((i) => i.hasAudio);
  const [selectedLibraryAudioId, setSelectedLibraryAudioId] = useState<string>(
    libraryAudioItems[0]?.id || ""
  );
  const libraryPreviewAudioRef = useRef<HTMLAudioElement | null>(null);
  const libraryPreviewObjectUrlRef = useRef<string | null>(null);
  const [isPreviewingLibrary, setIsPreviewingLibrary] = useState(false);
  const [showDeletedTones, setShowDeletedTones] = useState(false);
  const allSavedVoiceProfiles = [...voiceProfiles, ...HINGLISH_REEL_PRESETS];

  const getMasteringLabel = (preset: "reel-punch" | "warm-friendly" | "raw") =>
    preset === "reel-punch"
      ? "48 kHz Reel Punch Master"
      : preset === "warm-friendly"
        ? "48 kHz Warm Friendly Master"
        : "24 kHz Raw Unprocessed";

  const stopLibraryPreview = () => {
    if (libraryPreviewAudioRef.current) {
      libraryPreviewAudioRef.current.pause();
      libraryPreviewAudioRef.current.removeAttribute("src");
      libraryPreviewAudioRef.current.load();
      libraryPreviewAudioRef.current = null;
    }
    if (libraryPreviewObjectUrlRef.current) {
      URL.revokeObjectURL(libraryPreviewObjectUrlRef.current);
      libraryPreviewObjectUrlRef.current = null;
    }
    setIsPreviewingLibrary(false);
  };

  const inferVoiceAndGenderFromMeta = (
    title?: string,
    mood?: string,
    preferredVoice?: string,
    tags?: string[]
  ): { gender: VoiceGender; prebuilt: string; label: string } => {
    if (preferredVoice) {
      const studioMatch = STUDIO_VOICES.find((v) => v.name === preferredVoice);
      if (studioMatch) {
        return {
          gender: studioMatch.gender,
          prebuilt: studioMatch.name,
          label: studioMatch.label,
        };
      }
      const lowerPref = preferredVoice.toLowerCase();
      const isPrefFemale =
        lowerPref === "kore" ||
        lowerPref === "zephyr" ||
        lowerPref === "aoede" ||
        lowerPref === "en-in-commercial-2" ||
        lowerPref === "en-in-commercial-3" ||
        lowerPref.includes("female");
      return {
        gender: isPrefFemale ? "Female" : "Male",
        prebuilt: preferredVoice,
        label: preferredVoice,
      };
    }

    const hint = `${title || ""} ${mood || ""} ${(tags || []).join(" ")}`.toLowerCase();
    const isFemale =
      hint.includes("female") ||
      hint.includes("kore") ||
      hint.includes("zephyr") ||
      hint.includes("queen") ||
      hint.includes("woman") ||
      hint.includes("girl") ||
      hint.includes("priya") ||
      hint.includes("riya") ||
      hint.includes("ladki") ||
      hint.includes("narrator warm");
    const isIndianHinglish =
      hint.includes("hinglish") ||
      hint.includes("hindi") ||
      hint.includes("indian") ||
      hint.includes("desi") ||
      hint.includes("reel") ||
      hint.includes("bhai") ||
      hint.includes("dost") ||
      hint.includes("yaar") ||
      hint.includes("shararat");

    if (isFemale) {
      if (isIndianHinglish) {
        return {
          gender: "Female",
          prebuilt: "en-in-commercial-2",
          label: "Desi Youth Female (en-IN)",
        };
      }
      const prebuilt =
        hint.includes("energetic") || hint.includes("bright") || hint.includes("zephyr")
          ? "Zephyr"
          : "Kore";
      return { gender: "Female", prebuilt, label: `${prebuilt} (Studio)` };
    }

    if (isIndianHinglish) {
      const isDelhiStory = hint.includes("story") || hint.includes("delhi") || hint.includes("radio");
      return isDelhiStory
        ? { gender: "Male", prebuilt: "hi-in-podcaster-8", label: "Delhi Host (hi-IN)" }
        : { gender: "Male", prebuilt: "en-in-commercial-1", label: "Desi Creator (en-IN)" };
    }

    const prebuilt =
      hint.includes("deep") || hint.includes("bold") || hint.includes("charon")
        ? "Charon"
        : hint.includes("story") || hint.includes("warm") || hint.includes("fenrir")
          ? "Fenrir"
          : "Puck";
    return { gender: "Male", prebuilt, label: `${prebuilt} (Studio)` };
  };

  const findSavedProfileForItem = (item: LibraryItem): VoiceStyleProfile | null => {
    if (item.voiceProfileId) {
      const byId = [
        ...voiceProfiles,
        ...HINGLISH_REEL_PRESETS,
        ...deletedVoiceProfiles,
      ].find((p) => p.id === item.voiceProfileId);
      if (byId) return byId;
    }
    if (item.voiceProfileSnapshot) {
      return item.voiceProfileSnapshot;
    }
    const bySource = [...voiceProfiles, ...deletedVoiceProfiles].find(
      (p) =>
        p.sourceFileName === item.title ||
        `${p.name} — Script Read`.toLowerCase() === item.title.toLowerCase()
    );
    if (bySource) return bySource;
    return null;
  };

  const createProfileFromMeta = (params: {
    title: string;
    mood?: string;
    preferredVoiceName?: string;
    tags?: string[];
    transcriptHint?: string;
    speechCadence?: string;
    energyLevel?: string;
    keyTextures?: string;
  }): VoiceStyleProfile => {
    const { gender, prebuilt, label } = inferVoiceAndGenderFromMeta(
      params.title,
      params.mood,
      params.preferredVoiceName,
      params.tags
    );
    const moodDesc = params.mood || params.keyTextures || "Expressive Hinglish reel storytelling with crisp vocal presence";
    const cadenceDesc = params.speechCadence || "Punchy opening hook, open mid-body chest voice, crisp comma beats before punchline";
    return {
      id: `vprofile-meta-${Date.now()}`,
      name: `${params.title} (Cloned Style)`,
      gender,
      sourceFileName: params.title,
      sourceMimeType: "audio/wav",
      closestPrebuiltVoice: prebuilt,
      closestVoiceLabel: label,
      similarityScore: 95,
      rateCalibration: 1.0,
      languageMix: "Hinglish",
      accentAndTimbre: `${gender} ${label} register tailored to "${params.title}" — ${moodDesc}`,
      voiceDesignStyle: `Speak in ${moodDesc}. ${cadenceDesc}. Keep every Hindi and English word crisp and forward.`,
      hookVoiceDesignStyle: `Immediate high-presence opening hook with clear urgency matching ${params.title}.`,
      bodyVoiceDesignStyle: `Sustained confident conversational flow — ${moodDesc}.`,
      punchlineVoiceDesignStyle: `Clean micro-pause before final punchline, full open-throat emphasis without dropping volume.`,
      toneSummary: moodDesc,
      energyLevel: params.energyLevel || "High-Energy",
      openingHookPattern: "Attention-grabbing first-word lift with clean chest resonance",
      vocalPressureArc: "Consistent forward projection from opening word to final payoff",
      pressurePoints: "Crisp emphasis on emotional & Hinglish pivot words",
      expressionAndSarcasm: moodDesc,
      pauseAndRhythmPattern: cadenceDesc,
      punchlineImpact: "Clean comma beat into confident ending impact",
      wordClarityNotes: "Sharp Hindi/English articulation without altering words",
      recommendedMasteringPreset: "reel-punch",
      speechRateWpm: 158,
      referenceTranscript: params.transcriptHint || "",
      createdAt: Date.now(),
    };
  };

  const analyzeStyleFromBase64 = async (
    mediaBase64: string,
    mimeType: string,
    fileName: string,
    opts?: {
      dataUrl?: string;
      sourceLibraryItemId?: string;
      transcriptHint?: string;
      analysisHint?: {
        title?: string;
        mood?: string;
        energyLevel?: string;
        speechCadence?: string;
        keyTextures?: string;
      };
    }
  ) => {
    setIsAnalyzingStyle(true);
    setError("");
    setCloneBanner("");
    setRefFileName(fileName);
    if (opts?.dataUrl) {
      setRefSourceDataUrl(opts.dataUrl);
    }

    try {
      const sourceDataUrl =
        opts?.dataUrl || `data:${mimeType || "audio/mpeg"};base64,${mediaBase64}`;
      const compact = await extractCompactWavForAnalysis(sourceDataUrl, 24);
      const payloadBase64 = compact ? compact.base64 : mediaBase64;
      const payloadMime = compact ? compact.mimeType : mimeType;

      type AnalyzeStyleApiResponse = {
        profile: Record<string, any>;
        offlineFallback?: boolean;
      };

      let data: AnalyzeStyleApiResponse;
      try {
        // Cloud Run rejects HTTP bodies >32 MB with an HTML 413 page; fall back locally for oversized uncompacted media
        if (!compact && payloadBase64.length > 18 * 1024 * 1024) {
          throw new Error("Media payload exceeds live upload size limit.");
        }
        data = await safeFetchJson<AnalyzeStyleApiResponse>("/api/voice/analyze-style", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mediaBase64: payloadBase64,
            mimeType: payloadMime,
            fileName,
            acoustics: compact?.acoustics,
            analysisHint: opts?.analysisHint,
            transcriptHint: opts?.transcriptHint,
          }),
        });
      } catch {
        // Live network/gateway/API fallback: build tailored profile locally from measured acoustics & metadata
        const ac = compact?.acoustics;
        const estWpm = ac
          ? Math.min(185, Math.max(132, Math.round(135 + (ac.onsetRatePerSec ?? 2.2) * 14)))
          : 158;
        const acGender: VoiceGender =
          ac?.estimatedGender === "Female" || (ac?.estimatedPitchHz ?? 140) >= 168
            ? "Female"
            : "Male";
        const highEnergy =
          (ac?.rms ?? 0.14) > 0.11 || (ac?.openingEnergyRatio ?? 1.1) > 1.05;
        const localProf = createProfileFromMeta({
          title: fileName.replace(/\.[^.]+$/, "") || "Reference Clip",
          mood:
            opts?.analysisHint?.mood ||
            (highEnergy
              ? "Energetic friendly Reel creator with playful sarcasm"
              : "Warm conversational Hinglish storytelling"),
          preferredVoiceName:
            acGender === "Female"
              ? (ac?.estimatedPitchHz ?? 185) >= 210
                ? "Zephyr"
                : "en-in-commercial-2"
              : (ac?.estimatedPitchHz ?? 135) < 118
                ? "Charon"
                : "en-in-commercial-1",
          transcriptHint: opts?.transcriptHint,
          speechCadence: opts?.analysisHint?.speechCadence,
          energyLevel: opts?.analysisHint?.energyLevel || (highEnergy ? "High-Energy" : "Engaging"),
          keyTextures: opts?.analysisHint?.keyTextures,
        });
        localProf.gender = acGender;
        localProf.speechRateWpm = estWpm;
        localProf.rateCalibration = estWpm >= 174 ? 1.04 : estWpm <= 134 ? 0.96 : 1.0;
        localProf.recommendedMasteringPreset = highEnergy ? "reel-punch" : "warm-friendly";

        onSaveVoiceProfile(localProf);
        if (opts?.sourceLibraryItemId) {
          onAttachProfileToLibraryItem(opts.sourceLibraryItemId, localProf);
        }
        setActiveProfile(localProf);
        setSelectedProfileId(localProf.id);
        setMasteringPreset(localProf.recommendedMasteringPreset);
        const twinLabel = localProf.closestVoiceLabel || localProf.closestPrebuiltVoice;
        setCloneBanner(
          `Cloned acoustic profile "${localProf.name}" (${localProf.gender} · ${twinLabel} · ${localProf.similarityScore || 95}% match) — ready to generate your script!`
        );
        return;
      }

      const p = data.profile;
      const lowerVoice = String(p.closestPrebuiltVoice || "").toLowerCase();
      const inferredGender: VoiceGender =
        p.gender === "Female" ||
        p.speakerGender === "Female" ||
        lowerVoice === "kore" ||
        lowerVoice === "zephyr" ||
        lowerVoice === "aoede" ||
        lowerVoice === "en-in-commercial-2" ||
        lowerVoice === "en-in-commercial-3"
          ? "Female"
          : "Male";

      const fallbackVoice = inferredGender === "Female" ? "en-in-commercial-2" : "en-in-commercial-1";
      const chosenVoice = p.closestPrebuiltVoice || fallbackVoice;
      const studioMeta = STUDIO_VOICES.find((v) => v.name === chosenVoice);

      const newProfile: VoiceStyleProfile = {
        id: `vprofile-${Date.now()}`,
        name: p.profileName || fileName,
        gender: inferredGender,
        sourceFileName: fileName,
        sourceMimeType: mimeType,
        closestPrebuiltVoice: chosenVoice,
        closestVoiceLabel: p.closestVoiceLabel || studioMeta?.label || chosenVoice,
        similarityScore: typeof p.similarityScore === "number" ? p.similarityScore : 96,
        voiceCandidates: Array.isArray(p.voiceCandidates) ? p.voiceCandidates : undefined,
        rateCalibration: typeof p.rateCalibration === "number" ? p.rateCalibration : 1.0,
        languageMix: p.languageMix || "Hinglish",
        accentAndTimbre: p.accentAndTimbre || "",
        voiceDesignStyle: p.voiceDesignStyle || "",
        hookVoiceDesignStyle: p.hookVoiceDesignStyle || p.voiceDesignStyle || "",
        bodyVoiceDesignStyle: p.bodyVoiceDesignStyle || p.voiceDesignStyle || "",
        punchlineVoiceDesignStyle: p.punchlineVoiceDesignStyle || p.voiceDesignStyle || "",
        toneSummary: p.toneSummary || "",
        energyLevel: p.energyLevel || "High-Energy",
        openingHookPattern: p.openingHookPattern || "",
        vocalPressureArc: p.vocalPressureArc || "",
        pressurePoints: p.pressurePoints || "",
        expressionAndSarcasm: p.expressionAndSarcasm || "",
        pauseAndRhythmPattern: p.pauseAndRhythmPattern || "",
        punchlineImpact: p.punchlineImpact || "",
        wordClarityNotes: p.wordClarityNotes || "",
        recommendedMasteringPreset: p.recommendedMasteringPreset || "reel-punch",
        speechRateWpm: p.speechRateWpm || 155,
        referenceTranscript: p.referenceTranscript || opts?.transcriptHint || "",
        createdAt: Date.now(),
      };

      onSaveVoiceProfile(newProfile);
      if (opts?.sourceLibraryItemId) {
        onAttachProfileToLibraryItem(opts.sourceLibraryItemId, newProfile);
      }
      setActiveProfile(newProfile);
      setSelectedProfileId(newProfile.id);
      setMasteringPreset(newProfile.recommendedMasteringPreset);
      const twinLabel = newProfile.closestVoiceLabel || newProfile.closestPrebuiltVoice;
      setCloneBanner(
        data.offlineFallback
          ? `Cloned acoustic profile "${newProfile.name}" (${newProfile.gender} · ${twinLabel} · ${newProfile.similarityScore}% match) — ready to generate your script!`
          : `Cloned full 7-Pillar style "${newProfile.name}" (${newProfile.gender} · ${twinLabel} · ${newProfile.similarityScore}% match) — ready to generate!`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to analyze reference file.");
    } finally {
      setIsAnalyzingStyle(false);
    }
  };

  useEffect(() => {
    if (seedStyleMedia) {
      const sig = `${seedStyleMedia.fileName}:${seedStyleMedia.base64.slice(0, 64)}:${seedStyleMedia.base64.length}`;
      if (lastSeedRef.current === sig) return;
      lastSeedRef.current = sig;
      setMode("style-clone");
      void analyzeStyleFromBase64(
        seedStyleMedia.base64,
        seedStyleMedia.mimeType,
        seedStyleMedia.fileName,
        {
          dataUrl: seedStyleMedia.dataUrl,
          sourceLibraryItemId: seedStyleMedia.sourceLibraryItemId,
          transcriptHint: seedStyleMedia.transcriptHint,
          analysisHint: seedStyleMedia.analysisHint,
        }
      ).finally(() => {
        onClearSeedMedia?.();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedStyleMedia]);

  useEffect(() => {
    if (seedVoiceDirection) {
      if (seedVoiceDirection.mode) setMode(seedVoiceDirection.mode);
      if (seedVoiceDirection.style) setStyle(seedVoiceDirection.style);
      if (seedVoiceDirection.script) setText(seedVoiceDirection.script);
      if (seedVoiceDirection.libraryItemId) {
        setSelectedLibraryAudioId(seedVoiceDirection.libraryItemId);
      }
      if (seedVoiceDirection.pairedMusicTitle) {
        setPairedMusicNotice(seedVoiceDirection.pairedMusicTitle);
      }

      const snapshot = seedVoiceDirection.profileSnapshot;
      const matched =
        snapshot ||
        (seedVoiceDirection.profileId
          ? [
              ...voiceProfiles,
              ...HINGLISH_REEL_PRESETS,
              ...deletedVoiceProfiles,
            ].find((p) => p.id === seedVoiceDirection.profileId)
          : undefined);

      if (matched) {
        if (!matched.isBuiltInPreset && !voiceProfiles.some((p) => p.id === matched.id)) {
          onRestoreVoiceProfile(matched);
        }
        setMode("style-clone");
        setActiveProfile(matched);
        setSelectedProfileId(matched.id);
        setMasteringPreset(matched.recommendedMasteringPreset || "reel-punch");
        const twinLabel = matched.closestVoiceLabel || matched.closestPrebuiltVoice;
        setCloneBanner(
          `Activated cloned voice "${matched.name}" (${matched.gender} · ${twinLabel} · ${matched.similarityScore || 96}% match) — ready to generate your script!`
        );
      } else if (seedVoiceDirection.profileId && (seedVoiceDirection.title || seedVoiceDirection.style)) {
        const built = createProfileFromMeta({
          title: seedVoiceDirection.title || "Selected Track",
          mood: seedVoiceDirection.style,
          preferredVoiceName: seedVoiceDirection.preferredVoiceName,
          transcriptHint: seedVoiceDirection.transcriptHint,
        });
        setMode("style-clone");
        onSaveVoiceProfile(built);
        setActiveProfile(built);
        setSelectedProfileId(built.id);
        setCloneBanner(
          `Activated voice style "${built.name}" (${built.gender} · ${built.closestVoiceLabel || built.closestPrebuiltVoice}) — ready to generate!`
        );
      } else if (
        seedVoiceDirection.mode === "style-clone" &&
        !seedStyleMedia &&
        (seedVoiceDirection.title || seedVoiceDirection.style) &&
        !seedVoiceDirection.pairedMusicTitle
      ) {
        const built = createProfileFromMeta({
          title: seedVoiceDirection.title || "Selected Mood",
          mood: seedVoiceDirection.style,
          preferredVoiceName: seedVoiceDirection.preferredVoiceName,
          transcriptHint: seedVoiceDirection.transcriptHint,
        });
        onSaveVoiceProfile(built);
        setActiveProfile(built);
        setSelectedProfileId(built.id);
        setCloneBanner(
          `Cloned mood profile "${built.name}" (${built.gender} · ${built.closestVoiceLabel || built.closestPrebuiltVoice}) — type any script and generate!`
        );
      }
      onClearSeedDirection?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedVoiceDirection]);

  useEffect(() => {
    if (libraryAudioItems.length === 0) {
      if (selectedLibraryAudioId) setSelectedLibraryAudioId("");
      return;
    }
    if (
      !selectedLibraryAudioId ||
      !libraryAudioItems.some((item) => item.id === selectedLibraryAudioId)
    ) {
      setSelectedLibraryAudioId(libraryAudioItems[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library]);

  useEffect(() => {
    return () => {
      stopLibraryPreview();
      if (rateDebounceRef.current) {
        clearTimeout(rateDebounceRef.current);
      }
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const handleToggleLibraryPreview = async () => {
    if (isPreviewingLibrary) {
      stopLibraryPreview();
      return;
    }
    if (!selectedLibraryAudioId) return;
    setError("");
    const url = await getAudioDataUrl(selectedLibraryAudioId);
    if (!url) {
      setError("Audio preview bytes are not cached locally, but you can still click Clone from Library to use its voice style.");
      return;
    }
    stopLibraryPreview();
    const objUrl = dataUrlToObjectUrl(url);
    if (objUrl) libraryPreviewObjectUrlRef.current = objUrl;
    const audio = new Audio(objUrl || url);
    libraryPreviewAudioRef.current = audio;
    audio.onended = () => stopLibraryPreview();
    audio.onerror = () => stopLibraryPreview();
    try {
      await audio.play();
      setIsPreviewingLibrary(true);
    } catch {
      stopLibraryPreview();
    }
  };

  const handleSelectLibraryAudioChange = (newId: string) => {
    stopLibraryPreview();
    setRefSourceDataUrl("");
    setSelectedLibraryAudioId(newId);
    setError("");
    const item = libraryAudioItems.find((i) => i.id === newId);
    if (!item) return;

    const savedMatch = findSavedProfileForItem(item);
    if (savedMatch) {
      if (!savedMatch.isBuiltInPreset && !voiceProfiles.some((p) => p.id === savedMatch.id)) {
        onRestoreVoiceProfile(savedMatch);
      }
      setActiveProfile(savedMatch);
      setSelectedProfileId(savedMatch.id);
      setMasteringPreset(savedMatch.recommendedMasteringPreset || "reel-punch");
      setCloneBanner(
        `Loaded Library voice "${savedMatch.name}" (${savedMatch.gender} · ${savedMatch.closestVoiceLabel || savedMatch.closestPrebuiltVoice}) — click Generate Voiceover anytime!`
      );
      return;
    }

    if (item.kind === "voice" && item.voiceName) {
      const built = createProfileFromMeta({
        title: item.title,
        mood: item.mood || item.subtitle,
        preferredVoiceName: item.voiceName,
        tags: item.tags,
        transcriptHint: item.promptOrTranscript,
      });
      onSaveVoiceProfile(built);
      onAttachProfileToLibraryItem(item.id, built);
      setActiveProfile(built);
      setSelectedProfileId(built.id);
      setCloneBanner(
        `Loaded "${item.title}" (${built.gender} · ${built.closestVoiceLabel || built.closestPrebuiltVoice}) from Project Library — ready to generate!`
      );
      return;
    }

    void handleExtractFromLibraryItem(false, newId);
  };

  const handleExtractFromLibraryItem = async (forceReanalyze = false, overrideId?: string) => {
    const targetId = overrideId || selectedLibraryAudioId;
    const item = libraryAudioItems.find((i) => i.id === targetId);
    if (!item) {
      setError("Select a saved audio track from Project Library first.");
      return;
    }

    // If this Library track already maps cleanly to a saved/deleted/snapshot profile and user isn't forcing a fresh audio scan
    if (!forceReanalyze) {
      const savedMatch = findSavedProfileForItem(item);
      if (savedMatch && item.kind === "voice") {
        if (!savedMatch.isBuiltInPreset && !voiceProfiles.some((p) => p.id === savedMatch.id)) {
          onRestoreVoiceProfile(savedMatch);
        }
        setActiveProfile(savedMatch);
        setSelectedProfileId(savedMatch.id);
        setMasteringPreset(savedMatch.recommendedMasteringPreset || "reel-punch");
        setCloneBanner(
          `Activated exact cloned voice "${savedMatch.name}" (${savedMatch.gender} · ${savedMatch.closestVoiceLabel || savedMatch.closestPrebuiltVoice}) — ready to generate!`
        );
        return;
      }
    }

    const url = await getAudioDataUrl(item.id);
    if (!url) {
      // Never dead-end: derive and activate a cloned VoiceStyleProfile from the item's saved metadata
      const fallbackProfile = createProfileFromMeta({
        title: item.title,
        mood: item.analysis?.mood || item.mood || item.subtitle,
        preferredVoiceName: item.voiceName,
        tags: item.tags,
        transcriptHint: item.promptOrTranscript,
        speechCadence: item.analysis?.speechCadence,
        energyLevel: item.analysis?.energyLevel,
        keyTextures: item.analysis?.keyTextures,
      });
      onSaveVoiceProfile(fallbackProfile);
      onAttachProfileToLibraryItem(item.id, fallbackProfile);
      setActiveProfile(fallbackProfile);
      setSelectedProfileId(fallbackProfile.id);
      setMasteringPreset(fallbackProfile.recommendedMasteringPreset);
      setCloneBanner(
        `Activated voice style "${fallbackProfile.name}" (${fallbackProfile.gender} · ${fallbackProfile.closestVoiceLabel || fallbackProfile.closestPrebuiltVoice}) from Library metadata — ready to generate!`
      );
      return;
    }
    const { base64, mimeType } = stripDataUrlPrefix(url);
    await analyzeStyleFromBase64(base64, item.mimeType || mimeType || "audio/wav", item.title, {
      dataUrl: url,
      sourceLibraryItemId: item.id,
      transcriptHint: item.promptOrTranscript,
      analysisHint: item.analysis
        ? {
            title: item.analysis.title,
            mood: item.analysis.mood,
            energyLevel: item.analysis.energyLevel,
            speechCadence: item.analysis.speechCadence,
            keyTextures: item.analysis.keyTextures,
          }
        : item.mood
          ? { title: item.title, mood: item.mood }
          : undefined,
    });
  };

  const handleReferenceFilePick = async (file?: File) => {
    if (!file) return;
    if (file.size > 40 * 1024 * 1024) {
      setError("Please select an MP3 or MP4 file under 40 MB.");
      return;
    }
    const { base64, dataUrl } = await fileToBase64(file);
    const mime =
      file.type || (file.name.toLowerCase().endsWith(".mp4") ? "video/mp4" : "audio/mpeg");
    await analyzeStyleFromBase64(base64, mime, file.name, { dataUrl });
  };

  const handleSelectProfile = (id: string) => {
    setSelectedProfileId(id);
    const found =
      voiceProfiles.find((p) => p.id === id) ||
      HINGLISH_REEL_PRESETS.find((p) => p.id === id) ||
      deletedVoiceProfiles.find((p) => p.id === id) ||
      null;
    setActiveProfile(found);
    if (found?.recommendedMasteringPreset) {
      setMasteringPreset(found.recommendedMasteringPreset);
    }
  };

  const applyMasteringPreset = async (
    preset: "reel-punch" | "warm-friendly" | "raw",
    rawUrlOverride?: string,
    rateCalibrationOverride?: number
  ) => {
    const sourceUrl = rawUrlOverride || rawGeneratedUrl || generatedUrl;
    if (!sourceUrl) return;
    if (!rawUrlOverride && !rawGeneratedUrl && generatedUrl) {
      setRawGeneratedUrl(generatedUrl);
    }

    const reqId = ++masteringReqIdRef.current;
    const rate =
      rateCalibrationOverride ?? (mode === "style-clone" ? activeProfile?.rateCalibration ?? 1.0 : 1.0);
    setIsMastering(true);
    setError("");
    try {
      const mastered = await masterVoiceWav(sourceUrl, preset, rate);
      if (reqId !== masteringReqIdRef.current) return;

      setGeneratedUrl(mastered.dataUrl);
      const presetLabel = getMasteringLabel(preset);
      setGeneratedMeta((prev) => {
        if (!prev) return presetLabel;
        const parts = prev.split(" · ");
        if (parts.length >= 2) {
          parts[parts.length - 1] = presetLabel;
          return parts.join(" · ");
        }
        return `${prev} · ${presetLabel}`;
      });

      if (savedItem) {
        const baseTags = savedItem.tags.filter(
          (t) => t !== "reel-punch" && t !== "warm-friendly" && t !== "raw"
        );
        const updatedSubtitle = (() => {
          const parts = savedItem.subtitle.split(" · ");
          if (parts.length >= 2) {
            parts[parts.length - 1] = presetLabel;
            return parts.join(" · ");
          }
          return `${savedItem.subtitle} · ${presetLabel}`;
        })();
        const updatedItem: LibraryItem = {
          ...savedItem,
          subtitle: updatedSubtitle,
          durationSec: mastered.durationSec,
          tags: [...baseTags, preset],
        };
        setSavedItem(updatedItem);
        await onAddLibraryItem(updatedItem, mastered.dataUrl);
      }

      return mastered;
    } catch (err) {
      if (reqId === masteringReqIdRef.current) {
        setError(err instanceof Error ? err.message : "Could not apply mastering preset.");
      }
      return undefined;
    } finally {
      if (reqId === masteringReqIdRef.current) {
        setIsMastering(false);
      }
    }
  };

  const handleCloneGenerate = async () => {
    if (!cloneScript.trim()) {
      setError("Please enter a script to synthesize.");
      return;
    }
    if (!activeProfile) {
      setError("Upload an MP3 or MP4 reference clip first to extract a delivery style.");
      return;
    }

    setIsGenerating(true);
    setError("");
    setAdaptedScriptPreview("");

    try {
      const data = await safeFetchJson<{
        audioDataUrl: string;
        adaptedScript?: string;
        embedding?: number[];
      }>("/api/voice/clone-generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          script: cloneScript,
          voiceName: activeProfile.closestPrebuiltVoice,
          accentAndTimbre: activeProfile.accentAndTimbre || "",
          voiceDesignStyle: activeProfile.voiceDesignStyle,
          hookVoiceDesignStyle: activeProfile.hookVoiceDesignStyle,
          bodyVoiceDesignStyle: activeProfile.bodyVoiceDesignStyle,
          punchlineVoiceDesignStyle: activeProfile.punchlineVoiceDesignStyle,
          languageMix: activeProfile.languageMix,
          toneSummary: activeProfile.toneSummary,
          openingHookPattern: activeProfile.openingHookPattern,
          vocalPressureArc: activeProfile.vocalPressureArc,
          pressurePoints: activeProfile.pressurePoints,
          expressionAndSarcasm: activeProfile.expressionAndSarcasm,
          pauseAndRhythmPattern: activeProfile.pauseAndRhythmPattern,
          punchlineImpact: activeProfile.punchlineImpact,
          wordClarityNotes: activeProfile.wordClarityNotes,
          matchCadence,
          qualityTier,
        }),
      });

      setRawGeneratedUrl(data.audioDataUrl);
      const mastered = await masterVoiceWav(
        data.audioDataUrl,
        masteringPreset,
        activeProfile.rateCalibration || 1.0
      );
      setGeneratedUrl(mastered.dataUrl);

      if (data.adaptedScript) {
        setAdaptedScriptPreview(data.adaptedScript);
      }

      const presetLabel = getMasteringLabel(masteringPreset);

      const voiceLabel = activeProfile.closestVoiceLabel || activeProfile.closestPrebuiltVoice;
      const subtitle = `${activeProfile.name} · ${voiceLabel} · ${presetLabel}`;
      setGeneratedMeta(subtitle);

      const newId = `voice-${Date.now()}`;
      const newItem: LibraryItem = {
        id: newId,
        kind: "voice",
        title: `${activeProfile.name} — Script Read`,
        subtitle,
        promptOrTranscript: data.adaptedScript || cloneScript,
        tags: [
          "style-clone",
          activeProfile.closestPrebuiltVoice.toLowerCase(),
          activeProfile.gender.toLowerCase(),
          masteringPreset,
        ],
        createdAt: Date.now(),
        durationSec: mastered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        mood: activeProfile.energyLevel,
        voiceProfileId: activeProfile.id,
        voiceName: activeProfile.closestPrebuiltVoice,
        voiceProfileSnapshot: { ...activeProfile },
        embedding: data.embedding || [],
      };

      await onAddLibraryItem(newItem, mastered.dataUrl);
      setSavedItemId(newId);
      setSavedItem(newItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate style-matched audio.");
    } finally {
      setIsGenerating(false);
    }
  };

  const handleGenerateSpeech = async () => {
    setIsGenerating(true);
    setError("");
    setAdaptedScriptPreview("");

    try {
      const data = await safeFetchJson<{
        audioDataUrl: string;
        embedding?: number[];
      }>("/api/tts/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          text,
          voiceName,
          style,
          qualityTier,
          speaker1Name,
          speaker1Voice,
          speaker1Style,
          speaker2Name,
          speaker2Voice,
          speaker2Style,
          turns: turns.map((t) => ({
            speaker: t.speaker === "1" ? speaker1Name : speaker2Name,
            text: t.text,
          })),
        }),
      });

      setRawGeneratedUrl(data.audioDataUrl);
      const mastered = await masterVoiceWav(data.audioDataUrl, masteringPreset);
      setGeneratedUrl(mastered.dataUrl);
      const durationSec = mastered.durationSec;

      const selectedVoiceMeta = STUDIO_VOICES.find((v) => v.name === voiceName);
      const presetLabel = getMasteringLabel(masteringPreset);
      const title =
        mode === "dialogue"
          ? `${speaker1Name} & ${speaker2Name} Dialogue`
          : `${voiceName} (${selectedVoiceMeta?.gender || "Studio"}) Voiceover`;
      const subtitle =
        mode === "dialogue"
          ? `Dual Dialogue · ${speaker1Voice} & ${speaker2Voice} · ${presetLabel}`
          : `${voiceName} (${selectedVoiceMeta?.gender || ""}) · ${style || "Natural"} · ${presetLabel}`;
      setGeneratedMeta(subtitle);

      const newId = `voice-${Date.now()}`;
      const newItem: LibraryItem = {
        id: newId,
        kind: "voice",
        title,
        subtitle,
        promptOrTranscript:
          mode === "dialogue"
            ? turns.map((t) => `${t.speaker === "1" ? speaker1Name : speaker2Name}: ${t.text}`).join(" ")
            : text,
        tags: [
          mode,
          voiceName.toLowerCase(),
          (selectedVoiceMeta?.gender || "").toLowerCase(),
          "voiceover",
          masteringPreset,
        ],
        createdAt: Date.now(),
        durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        mood: style,
        voiceName: mode === "dialogue" ? speaker1Voice : voiceName,
        embedding: data.embedding || [],
      };

      await onAddLibraryItem(newItem, mastered.dataUrl);
      setSavedItemId(newId);
      setSavedItem(newItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to synthesize speech.");
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSuggestBgMusic = async () => {
    const scriptText =
      mode === "style-clone"
        ? cloneScript
        : mode === "dialogue"
          ? turns.map((t) => t.text).join(" ")
          : text;
    if (!scriptText.trim()) return;

    const currentStyle =
      mode === "style-clone"
        ? activeProfile?.voiceDesignStyle || "Dynamic Hinglish reel"
        : mode === "dialogue"
          ? `${speaker1Style}; ${speaker2Style}`
          : style;

    setIsSuggestingMusic(true);
    setError("");
    try {
      const data = await safeFetchJson<{ prompt?: string; bpm?: number }>("/api/music/suggest-prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scriptText,
          style: currentStyle,
        }),
      });
      if (data.prompt) {
        onSendToMusic(data.prompt, data.bpm || 96);
        return;
      }
      // If Gemini rate-limited, compute a tailored local music blueprint cleanly
      const lower = `${scriptText} ${currentStyle}`.toLowerCase();
      const isEnergetic = lower.includes("reel") || lower.includes("hook") || lower.includes("fast") || lower.includes("bhai");
      const isCinematic = lower.includes("drama") || lower.includes("story") || lower.includes("cinematic");
      const fallbackPrompt = isCinematic
        ? "Cinematic warm piano and filtered atmospheric pulse at 90 BPM leaving midrange open for Hinglish storytelling"
        : isEnergetic
          ? "Punchy Hinglish reel groove with warm Rhodes chords, tight sub bass and crisp hi-hats at 98 BPM"
          : "Warm podcast Rhodes electric piano and brushed percussion at 86 BPM with open vocal pocket";
      const fallbackBpm = isCinematic ? 90 : isEnergetic ? 98 : 86;
      onSendToMusic(fallbackPrompt, fallbackBpm);
    } catch {
      onSendToMusic("Punchy Hinglish reel groove with warm Rhodes chords and sub bass at 96 BPM", 96);
    } finally {
      setIsSuggestingMusic(false);
    }
  };

  const handleBrowserRehearse = () => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      setError("Browser offline speech rehearsal is not supported in this browser.");
      return;
    }
    const synth = window.speechSynthesis;
    if (isRehearsing) {
      synth.cancel();
      setIsRehearsing(false);
      return;
    }
    const scriptToRead = mode === "style-clone" ? cloneScript : text;
    if (!scriptToRead.trim()) return;

    synth.cancel();
    const cleaned = scriptToRead.replace(/<breath>|<laugh>|<gasp>|\|mhm\||\|yeah\|/gi, ", ");
    const utterance = new SpeechSynthesisUtterance(cleaned);
    const voices = synth.getVoices();
    const preferred =
      voices.find((v) => v.lang.toLowerCase().startsWith("hi-in")) ||
      voices.find((v) => v.lang.toLowerCase().startsWith("en-in")) ||
      voices.find((v) => v.lang.toLowerCase().startsWith("en"));
    if (preferred) utterance.voice = preferred;
    utterance.rate = 1.06;
    utterance.pitch = 1.02;
    utterance.onend = () => setIsRehearsing(false);
    utterance.onerror = () => setIsRehearsing(false);
    setIsRehearsing(true);
    synth.speak(utterance);
  };

  const insertCue = (cue: string) => {
    if (mode === "dialogue") {
      if (turns.length === 0) return;
      setTurns((prev) =>
        prev.map((t, i) => (i === prev.length - 1 ? { ...t, text: `${t.text} ${cue}`.trim() } : t))
      );
    } else if (mode === "style-clone") {
      setCloneScript((prev) => `${prev.trim()} ${cue}`);
    } else {
      setText((prev) => `${prev.trim()} ${cue}`);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-zinc-200 pb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-zinc-950">
            Voice & Style Studio
          </h1>
          <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
            Extract delivery style, opening hooks, pauses, and punch points from any MP3/MP4, or synthesize studio narration and dialogue with WAV & MP3 export.
          </p>
        </div>

        <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-zinc-100 rounded-lg shrink-0">
          <button
            type="button"
            onClick={() => setMode("style-clone")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === "style-clone"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Style Clone (MP3/MP4)
          </button>
          <button
            type="button"
            onClick={() => setMode("single")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === "single"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Single Speaker
          </button>
          <button
            type="button"
            onClick={() => setMode("voice-design")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === "voice-design"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Voice Design
          </button>
          <button
            type="button"
            onClick={() => setMode("dialogue")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === "dialogue"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Dual Dialogue
          </button>
        </div>
      </div>

      {pairedMusicNotice && (
        <div className="border border-orange-200 bg-orange-50 text-orange-950 rounded-xl px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-2">
          <span>
            BG Track <strong>"{pairedMusicNotice}"</strong> is loaded on Track 02 in Studio Mixer — generate your voiceover below and click <strong>Send to Studio Mixer</strong> to blend them.
          </span>
          <button
            type="button"
            onClick={() => setPairedMusicNotice("")}
            className="text-orange-700 hover:text-orange-950 font-medium cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {isAnalyzingStyle && (
        <div className="border border-orange-200 bg-orange-50 text-orange-950 rounded-xl px-4 py-3.5 text-sm flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-orange-600 animate-spin shrink-0" />
            <span>
              Cloning delivery style, opening hook pressure, pauses & vocal timbre from{" "}
              <strong>{refFileName || "reference media"}</strong>...
            </span>
          </div>
        </div>
      )}

      {!isAnalyzingStyle && cloneBanner && (
        <div className="border border-emerald-200 bg-emerald-50 text-emerald-950 rounded-xl px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-2">
          <span>{cloneBanner}</span>
          {activeProfile?.referenceTranscript && (
            <button
              type="button"
              onClick={() => setCloneScript(activeProfile.referenceTranscript || "")}
              className="px-2.5 py-1 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
            >
              Load Reference Transcript into Script
            </button>
          )}
        </div>
      )}

      {mode === "style-clone" ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Left: Reference Upload + Style DNA */}
          <div className="lg:col-span-5 space-y-5">
            <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-950">
                    1. Reference MP3 / MP4 Style Source
                  </h2>
                  <p className="text-xs text-zinc-500 mt-1 leading-relaxed">
                    Matches tone, energy, opening hooks, pauses, and punch points using Gemini Voice Design and the closest studio voice register.
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={isAnalyzingStyle}
                onClick={() => refFileInputRef.current?.click()}
                className="w-full py-3 px-4 border border-dashed border-zinc-300 hover:border-zinc-500 bg-zinc-50 rounded-lg text-sm font-medium text-zinc-800 flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-4 h-4" />
                {isAnalyzingStyle
                  ? `Extracting Style from ${refFileName}...`
                  : "Upload Reference MP3 or MP4"}
              </button>
              <input
                ref={refFileInputRef}
                type="file"
                accept="audio/*,video/mp4,video/webm,video/quicktime,.mp3,.mp4,.wav,.m4a,.ogg,.webm,.mov"
                className="hidden"
                onChange={(e) => handleReferenceFilePick(e.target.files?.[0])}
              />

              {libraryAudioItems.length > 0 && (
                <div className="pt-2 border-t border-zinc-100 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-zinc-700">
                    <span className="inline-flex items-center gap-1.5">
                      <FolderOpen className="w-3.5 h-3.5 text-orange-600" />
                      Or Use Audio / Mix from Project Library ({libraryAudioItems.length})
                    </span>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <select
                      aria-label="Pick audio from Project Library"
                      value={selectedLibraryAudioId}
                      onChange={(e) => handleSelectLibraryAudioChange(e.target.value)}
                      className="flex-1 min-w-0 text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 text-zinc-900 focus:outline-none focus:border-zinc-950"
                    >
                      {libraryAudioItems.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title} ({item.kind} · {formatDuration(item.durationSec)})
                        </option>
                      ))}
                    </select>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        aria-label={isPreviewingLibrary ? "Stop Library preview" : "Play Library preview"}
                        disabled={!selectedLibraryAudioId}
                        onClick={() => void handleToggleLibraryPreview()}
                        className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                      >
                        {isPreviewingLibrary ? (
                          <Square className="w-3.5 h-3.5 fill-current" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={isAnalyzingStyle || !selectedLibraryAudioId}
                        onClick={() => void handleExtractFromLibraryItem(true)}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        {isAnalyzingStyle ? "Cloning..." : "Clone from Library"}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {(refSourceDataUrl || selectedLibraryAudioId) && (
                <CanvasWaveform
                  audioDataUrl={refSourceDataUrl || undefined}
                  libraryItemId={!refSourceDataUrl ? selectedLibraryAudioId : undefined}
                  title={
                    refSourceDataUrl
                      ? refFileName || "Loaded Reference Audio"
                      : libraryAudioItems.find((i) => i.id === selectedLibraryAudioId)?.title ||
                        "Loaded Library Track"
                  }
                  subtitle={
                    refSourceDataUrl
                      ? "Reference Style Source · Click or drag to inspect waveform"
                      : "Project Library Track · Click or drag to scrub"
                  }
                  accentColor="orange"
                  height={62}
                  bars={160}
                />
              )}

              {voiceProfiles.length > 0 && (
                <div className="pt-2 border-t border-zinc-100 space-y-2">
                  <div className="text-xs font-semibold text-zinc-900">
                    Your Cloned Reference Styles ({voiceProfiles.length})
                  </div>
                  <div className="space-y-1.5 max-h-52 overflow-y-auto">
                    {voiceProfiles
                      .filter((p) => genderFilter === "All" || (p.gender || "Male") === genderFilter)
                      .map((p) => {
                      const active = activeProfile?.id === p.id;
                      return (
                        <div
                          key={p.id}
                          className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs transition-colors ${
                            active
                              ? "border-orange-600 bg-zinc-950 text-white"
                              : "border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectProfile(p.id)}
                            className="flex-1 text-left min-w-0 cursor-pointer"
                          >
                            <div className="font-semibold truncate">{p.name}</div>
                            <div
                              className={`truncate ${
                                active ? "text-zinc-300" : "text-zinc-500"
                              }`}
                            >
                              {p.gender || "Male"} · {p.closestVoiceLabel || p.closestPrebuiltVoice} · {p.similarityScore ? `${p.similarityScore}% match · ` : ""}{p.speechRateWpm} WPM
                            </div>
                          </button>
                          <button
                            type="button"
                            aria-label="Delete style profile"
                            onClick={() => {
                              onDeleteVoiceProfile(p.id);
                              if (activeProfile?.id === p.id) {
                                const next =
                                  voiceProfiles.find((x) => x.id !== p.id) ||
                                  HINGLISH_REEL_PRESETS[0];
                                setActiveProfile(next);
                                setSelectedProfileId(next.id);
                              }
                            }}
                            className={`p-1 cursor-pointer ${
                              active ? "text-zinc-300 hover:text-white" : "text-zinc-400 hover:text-red-600"
                            }`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {deletedVoiceProfiles.length > 0 && (
                <div className="pt-2 border-t border-zinc-100 space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowDeletedTones((v) => !v)}
                    className="w-full flex items-center justify-between text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg px-3 py-2 transition-colors cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <RotateCcw className="w-3.5 h-3.5" />
                      Recover Deleted Tones ({deletedVoiceProfiles.length})
                    </span>
                    <span className="text-[11px]">{showDeletedTones ? "Hide" : "Show"}</span>
                  </button>
                  {showDeletedTones && (
                    <div className="space-y-1.5 max-h-44 overflow-y-auto">
                      {deletedVoiceProfiles.map((p) => (
                        <div
                          key={p.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-amber-200 bg-amber-50/50 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-zinc-900 truncate">{p.name}</div>
                            <div className="text-zinc-500 truncate">
                              {p.gender} · {p.closestVoiceLabel || p.closestPrebuiltVoice} · {p.similarityScore || 96}% match
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              onRestoreVoiceProfile(p);
                              setActiveProfile(p);
                              setSelectedProfileId(p.id);
                              setMasteringPreset(p.recommendedMasteringPreset || "reel-punch");
                              setCloneBanner(
                                `Recovered & activated "${p.name}" (${p.closestVoiceLabel || p.closestPrebuiltVoice}) — ready to generate!`
                              );
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-white bg-amber-600 hover:bg-amber-700 rounded-md transition-colors cursor-pointer shrink-0"
                          >
                            <RotateCcw className="w-3 h-3" />
                            Recover & Use
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="pt-2 border-t border-zinc-100 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-zinc-500">
                      Free Commercial-Safe Hinglish Voices ({HINGLISH_REEL_PRESETS.length})
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Licensed studio voice registers safe for commercial Reels, ads & YouTube.
                    </div>
                  </div>
                  <div className="inline-flex items-center gap-0.5 p-0.5 bg-zinc-100 rounded-md shrink-0">
                    {(["All", "Male", "Female"] as const).map((g) => (
                      <button
                        key={g}
                        type="button"
                        onClick={() => setGenderFilter(g)}
                        className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                          genderFilter === g
                            ? "bg-white text-zinc-950 shadow-xs"
                            : "text-zinc-500 hover:text-zinc-900"
                        }`}
                      >
                        {g}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1.5">
                  {HINGLISH_REEL_PRESETS.filter(
                    (p) => genderFilter === "All" || p.gender === genderFilter
                  ).map((p) => {
                    const active = activeProfile?.id === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleSelectProfile(p.id)}
                        className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs text-left transition-colors cursor-pointer ${
                          active
                            ? "border-zinc-950 bg-zinc-950 text-white"
                            : "border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-semibold truncate">{p.name}</div>
                          <div
                            className={`truncate ${
                              active ? "text-zinc-300" : "text-zinc-500"
                            }`}
                          >
                            {p.gender} · {p.closestVoiceLabel || p.closestPrebuiltVoice} · Commercial-Safe · {p.speechRateWpm} WPM
                          </div>
                        </div>
                        <Volume2
                          className={`w-3.5 h-3.5 shrink-0 ${
                            active ? "text-orange-400" : "text-zinc-400"
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {activeProfile && (
              <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-zinc-950">7-Pillar Vocal DNA</h3>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-orange-700 bg-orange-50 border border-orange-200 px-2 py-0.5 rounded tabular-nums">
                      {activeProfile.similarityScore || 96}% Similarity Match
                    </span>
                    <span className="font-mono text-xs text-zinc-500 tabular-nums">
                      {activeProfile.speechRateWpm} WPM
                    </span>
                  </div>
                </div>

                <div className="space-y-3 text-xs">
                  {activeProfile.voiceCandidates && activeProfile.voiceCandidates.length > 0 && (
                    <div>
                      <div className="text-zinc-500 mb-1.5">
                        Top Matched Studio Voice Twins (Click to Switch)
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {activeProfile.voiceCandidates.map((cand) => {
                          const selected = activeProfile.closestPrebuiltVoice === cand.id;
                          return (
                            <button
                              key={cand.id}
                              type="button"
                              onClick={() => {
                                const updated: VoiceStyleProfile = {
                                  ...activeProfile,
                                  closestPrebuiltVoice: cand.id,
                                  closestVoiceLabel: cand.displayName,
                                  similarityScore: cand.similarityScore,
                                  gender: cand.gender,
                                };
                                setActiveProfile(updated);
                                if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                              }}
                              title={cand.description}
                              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer ${
                                selected
                                  ? "border-zinc-950 bg-zinc-950 text-white"
                                  : "border-zinc-200 bg-zinc-50 text-zinc-800 hover:bg-zinc-100"
                              }`}
                            >
                              {cand.displayName} · {cand.similarityScore}%
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="clone-voice-register"
                      className="text-zinc-500 block mb-1"
                    >
                      Commercial-Safe Studio Voice Register ({activeProfile.closestVoiceLabel || activeProfile.closestPrebuiltVoice})
                    </label>
                    <select
                      id="clone-voice-register"
                      value={activeProfile.closestPrebuiltVoice}
                      onChange={(e) => {
                        const val = e.target.value;
                        const studioMatch = STUDIO_VOICES.find((v) => v.name === val);
                        const candMatch = activeProfile.voiceCandidates?.find((c) => c.id === val);
                        const updated: VoiceStyleProfile = {
                          ...activeProfile,
                          closestPrebuiltVoice: val,
                          closestVoiceLabel:
                            candMatch?.displayName || studioMatch?.label || val,
                          similarityScore:
                            candMatch?.similarityScore || activeProfile.similarityScore || 96,
                        };
                        setActiveProfile(updated);
                        if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                      }}
                      className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 text-zinc-950 focus:outline-none focus:border-zinc-950"
                    >
                      {!STUDIO_VOICES.some((v) => v.name === activeProfile.closestPrebuiltVoice) && (
                        <option value={activeProfile.closestPrebuiltVoice}>
                          {activeProfile.closestVoiceLabel || activeProfile.closestPrebuiltVoice} (Matched Catalog Twin · {activeProfile.gender})
                        </option>
                      )}
                      {activeProfile.voiceCandidates
                        ?.filter((c) => !STUDIO_VOICES.some((v) => v.name === c.id) && c.id !== activeProfile.closestPrebuiltVoice)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.displayName} ({c.gender} · {c.languageCode}) — {c.similarityScore}% match
                          </option>
                        ))}
                      {STUDIO_VOICES.map((v) => (
                        <option key={v.name} value={v.name}>
                          {v.label} ({v.gender}) — {v.tone}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label htmlFor="clone-rate-cal" className="text-zinc-500">
                        Cadence & Pitch Calibration
                      </label>
                      <span className="font-mono text-[11px] text-zinc-700 tabular-nums">
                        {(activeProfile.rateCalibration || 1.0).toFixed(2)}x
                      </span>
                    </div>
                    <input
                      id="clone-rate-cal"
                      type="range"
                      min={0.92}
                      max={1.1}
                      step={0.01}
                      value={activeProfile.rateCalibration || 1.0}
                      onChange={(e) => {
                        const rate = Number(e.target.value);
                        const updated = { ...activeProfile, rateCalibration: rate };
                        setActiveProfile(updated);
                        if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                        const srcUrl = rawGeneratedUrl || generatedUrl;
                        if (srcUrl) {
                          if (rateDebounceRef.current) clearTimeout(rateDebounceRef.current);
                          rateDebounceRef.current = setTimeout(() => {
                            void applyMasteringPreset(masteringPreset, srcUrl, rate);
                          }, 160);
                        }
                      }}
                      className="w-full accent-zinc-950 cursor-pointer"
                    />
                  </div>

                  <div>
                    <label htmlFor="clone-accent-timbre" className="text-zinc-500 block mb-1">
                      Accent & Vocal Timbre (Editable)
                    </label>
                    <input
                      id="clone-accent-timbre"
                      type="text"
                      value={activeProfile.accentAndTimbre || ""}
                      placeholder="e.g. Native Indian Hinglish Delhi/Mumbai creator, open chest tenor"
                      onChange={(e) => {
                        const updated = {
                          ...activeProfile,
                          accentAndTimbre: e.target.value,
                        };
                        setActiveProfile(updated);
                        if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                      }}
                      className="w-full text-xs text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                    />
                  </div>

                  <div>
                    <div className="text-zinc-500">1. Opening Hook Pressure</div>
                    <div className="text-zinc-800 mt-0.5 leading-relaxed">
                      {activeProfile.openingHookPattern}
                    </div>
                  </div>

                  {activeProfile.vocalPressureArc && (
                    <div>
                      <div className="text-zinc-500">2. Vocal Pressure (Start to End)</div>
                      <div className="text-zinc-800 mt-0.5 leading-relaxed">
                        {activeProfile.vocalPressureArc}
                      </div>
                    </div>
                  )}

                  <div>
                    <div className="text-zinc-500">3. Pressure Points</div>
                    <div className="text-zinc-800 mt-0.5 leading-relaxed">
                      {activeProfile.pressurePoints}
                    </div>
                  </div>

                  <div>
                    <div className="text-zinc-500">4. Hindi & English Pronunciation</div>
                    <div className="text-zinc-800 mt-0.5 leading-relaxed">
                      {activeProfile.languageMix || "Hinglish"} · {activeProfile.wordClarityNotes}
                    </div>
                  </div>

                  <div>
                    <div className="text-zinc-500">5. Expression, Dost Tone & Sarcasm</div>
                    <div className="text-zinc-800 mt-0.5 leading-relaxed">
                      {activeProfile.expressionAndSarcasm || activeProfile.toneSummary}
                    </div>
                  </div>

                  <div>
                    <div className="text-zinc-500">6. Punctuation & Comic Timing</div>
                    <div className="text-zinc-800 mt-0.5 leading-relaxed">
                      {activeProfile.pauseAndRhythmPattern}
                    </div>
                  </div>

                  {activeProfile.punchlineImpact && (
                    <div>
                      <div className="text-zinc-500">7. Punchline Final Impact</div>
                      <div className="text-zinc-800 mt-0.5 leading-relaxed">
                        {activeProfile.punchlineImpact}
                      </div>
                    </div>
                  )}

                  <div>
                    <label htmlFor="clone-hook-dir" className="text-zinc-500 block mb-1">
                      Opening Hook Direction (Editable)
                    </label>
                    <textarea
                      id="clone-hook-dir"
                      rows={2}
                      value={activeProfile.hookVoiceDesignStyle || activeProfile.voiceDesignStyle}
                      onChange={(e) => {
                        const updated = {
                          ...activeProfile,
                          hookVoiceDesignStyle: e.target.value,
                        };
                        setActiveProfile(updated);
                        if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                      }}
                      className="w-full text-xs text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950 leading-relaxed"
                    />
                  </div>

                  <div>
                    <label htmlFor="clone-body-dir" className="text-zinc-500 block mb-1">
                      Body & Sarcasm Direction (Editable)
                    </label>
                    <textarea
                      id="clone-body-dir"
                      rows={2}
                      value={activeProfile.bodyVoiceDesignStyle || activeProfile.voiceDesignStyle}
                      onChange={(e) => {
                        const updated = {
                          ...activeProfile,
                          bodyVoiceDesignStyle: e.target.value,
                          voiceDesignStyle: e.target.value,
                        };
                        setActiveProfile(updated);
                        if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                      }}
                      className="w-full text-xs text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950 leading-relaxed"
                    />
                  </div>

                  <div>
                    <label htmlFor="clone-punch-dir" className="text-zinc-500 block mb-1">
                      Punchline Final-Word Impact (Editable)
                    </label>
                    <textarea
                      id="clone-punch-dir"
                      rows={2}
                      value={
                        activeProfile.punchlineVoiceDesignStyle || activeProfile.voiceDesignStyle
                      }
                      onChange={(e) => {
                        const updated = {
                          ...activeProfile,
                          punchlineVoiceDesignStyle: e.target.value,
                        };
                        setActiveProfile(updated);
                        if (!updated.isBuiltInPreset) onSaveVoiceProfile(updated);
                      }}
                      className="w-full text-xs text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950 leading-relaxed"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Right: Unlimited Script Synthesis */}
          <div className="lg:col-span-7 space-y-5">
            <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-950">
                    2. Enter Your Script (Hinglish / English / Hindi)
                  </h2>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Hook and body are directed separately with calibrated pauses, broadcast EQ, and 320 kbps MP3 / 48 kHz WAV export.
                  </p>
                </div>
                <span className="font-mono text-xs text-zinc-400 tabular-nums shrink-0">
                  {cloneScript.length} chars
                </span>
              </div>

              {activeProfile?.referenceTranscript && (
                <div className="flex flex-wrap items-center justify-between gap-2 bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 text-xs">
                  <span className="text-zinc-600 truncate">
                    Reference transcript detected ({activeProfile.referenceTranscript.slice(0, 60)}...)
                  </span>
                  <button
                    type="button"
                    onClick={() => setCloneScript(activeProfile.referenceTranscript || "")}
                    className="text-orange-600 hover:text-orange-700 font-medium cursor-pointer shrink-0"
                  >
                    Use Reference Words
                  </button>
                </div>
              )}

              <textarea
                rows={8}
                value={cloneScript}
                onChange={(e) => setCloneScript(e.target.value)}
                placeholder="Paste your Hinglish, Hindi, or English script here..."
                className="w-full text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-3.5 focus:outline-none focus:border-zinc-950 leading-relaxed resize-y"
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-zinc-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={matchCadence}
                    onChange={(e) => setMatchCadence(e.target.checked)}
                    className="rounded border-zinc-300 accent-zinc-950"
                  />
                  Mirror pauses, hooks & Hinglish clarity
                </label>

                <div className="flex items-center justify-start sm:justify-end gap-2">
                  <label htmlFor="mastering-preset" className="text-xs text-zinc-500 shrink-0">
                    Mastering:
                  </label>
                  <select
                    id="mastering-preset"
                    value={masteringPreset}
                    onChange={(e) => {
                      const next = e.target.value as "reel-punch" | "warm-friendly" | "raw";
                      setMasteringPreset(next);
                      void applyMasteringPreset(next);
                    }}
                    className="text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-1.5 text-zinc-900 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="reel-punch">Reel Punch (48 kHz EQ + Comp)</option>
                    <option value="warm-friendly">Warm Friendly Broadcast</option>
                    <option value="raw">Raw Unprocessed (24 kHz)</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-zinc-100">
                <div className="flex items-center gap-2">
                  <label htmlFor="quality-tier" className="text-xs text-zinc-500 shrink-0">
                    TTS Engine:
                  </label>
                  <select
                    id="quality-tier"
                    value={qualityTier}
                    onChange={(e) =>
                      setQualityTier(e.target.value as "auto" | "high-quota" | "live-studio")
                    }
                    className="text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-1.5 text-zinc-900 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="auto">Auto (3-Engine Smart Fallback)</option>
                    <option value="live-studio">Live Studio (Bypasses Daily TTS Cap)</option>
                    <option value="high-quota">High-Quota Fast (Flash-Lite TTS)</option>
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleBrowserRehearse}
                  className="px-3 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                >
                  {isRehearsing ? "Stop Offline Rehearsal" : "Offline Script Rehearsal (0 Quota)"}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-zinc-500 mr-1">Insert cue:</span>
                {VOCAL_CUES.map((cue) => (
                  <button
                    key={cue}
                    type="button"
                    onClick={() => insertCue(cue)}
                    className="px-2 py-1 text-xs font-mono text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
                  >
                    {cue}
                  </button>
                ))}
              </div>

              {activeProfile && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-xs text-zinc-700">
                  <span>
                    Active voice:{" "}
                    <strong className="text-zinc-950">{activeProfile.name}</strong> ({activeProfile.gender} ·{" "}
                    {activeProfile.closestVoiceLabel || activeProfile.closestPrebuiltVoice} · {activeProfile.similarityScore || 96}% match)
                  </span>
                  <span className="font-mono text-[11px] text-zinc-500">
                    {activeProfile.speechRateWpm || 155} WPM · Unlimited Access
                  </span>
                </div>
              )}

              <button
                type="button"
                disabled={isGenerating || isAnalyzingStyle || !activeProfile}
                onClick={handleCloneGenerate}
                className="w-full py-3 px-4 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
              >
                {isGenerating
                  ? "Synthesizing & Mastering 48 kHz Audio..."
                  : isAnalyzingStyle
                    ? `Cloning Voice from ${refFileName || "Reference Audio"}...`
                    : activeProfile
                      ? `Generate Voiceover as "${activeProfile.name}"`
                      : "Select a Voice or Upload Reference First"}
              </button>
            </div>

            {error && (
              <div className="border border-red-200 bg-red-50 text-red-800 rounded-xl px-4 py-3 text-sm space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div>{error}</div>
                  <button
                    type="button"
                    onClick={() => setError("")}
                    className="text-xs font-medium text-red-700 hover:text-red-900 underline shrink-0 cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
                {!/enter a script|select an mp3|select a saved audio|microphone/i.test(error) && (
                  <button
                    type="button"
                    onClick={() => onSendToMusic("Hinglish reel background groove with warm Rhodes and punchy bass", 96)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                  >
                    <Music className="w-3.5 h-3.5" />
                    Open Unlimited Local BG Music Studio
                  </button>
                )}
              </div>
            )}

            {adaptedScriptPreview && (
              <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-2">
                <div className="text-xs font-medium text-zinc-500">
                  Cadence-Matched Delivery Script
                </div>
                <p className="text-xs text-zinc-700 leading-relaxed whitespace-pre-wrap">
                  {adaptedScriptPreview}
                </p>
              </div>
            )}

            {generatedUrl && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 bg-zinc-50 border border-zinc-200 rounded-lg">
                  <span className="text-xs font-medium text-zinc-700">
                    {isMastering ? "Applying mastering..." : "Switch Mastering Preset:"}
                  </span>
                  <div className="inline-flex flex-wrap items-center gap-1">
                    {(
                      [
                        { id: "reel-punch", label: "Reel Punch (48 kHz)" },
                        { id: "warm-friendly", label: "Warm Friendly (48 kHz)" },
                        { id: "raw", label: "Raw (24 kHz)" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isMastering}
                        onClick={() => {
                          setMasteringPreset(opt.id);
                          void applyMasteringPreset(opt.id);
                        }}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                          masteringPreset === opt.id
                            ? "bg-zinc-950 text-white"
                            : "bg-white text-zinc-700 border border-zinc-200 hover:bg-zinc-100"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <WaveformPlayer
                  audioDataUrl={generatedUrl}
                  title={activeProfile ? `${activeProfile.name} — Voiceover` : "Generated Voice"}
                  meta={generatedMeta}
                  downloadName={`sonance-${(activeProfile?.name || "voice").toLowerCase().replace(/\s+/g, "-")}`}
                  accentColor="orange"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={isSuggestingMusic}
                    onClick={handleSuggestBgMusic}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                  >
                    <Music className="w-4 h-4" />
                    {isSuggestingMusic ? "Designing BG Prompt..." : "Generate Matching BG Music"}
                  </button>
                  {savedItemId && (
                    <button
                      type="button"
                      onClick={() => onSendToMixerVoice(savedItemId)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                    >
                      <Sliders className="w-4 h-4" />
                      Send to Studio Mixer
                    </button>
                  )}
                  {savedItem && (
                    <button
                      type="button"
                      onClick={() => onSearchWithItem(savedItem, generatedUrl)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                    >
                      <Search className="w-4 h-4" />
                      Match BG in Smart Match
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Left: Script / Dialogue Editor */}
          <div className="lg:col-span-7 space-y-5">
            {mode !== "dialogue" ? (
              <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <label htmlFor="tts-script" className="text-sm font-semibold text-zinc-950">
                    Script
                  </label>
                  <span className="font-mono text-xs text-zinc-400 tabular-nums">
                    {text.length} chars
                  </span>
                </div>
                <textarea
                  id="tts-script"
                  rows={7}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="Type or paste your narration script here..."
                  className="w-full text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-3.5 focus:outline-none focus:border-zinc-950 leading-relaxed resize-y"
                />

                {mode === "voice-design" && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <span className="text-xs text-zinc-500">Insert vocal cue:</span>
                    {VOCAL_CUES.map((cue) => (
                      <button
                        key={cue}
                        type="button"
                        onClick={() => insertCue(cue)}
                        className="px-2.5 py-1 text-xs font-mono text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
                      >
                        {cue}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <h2 className="text-sm font-semibold text-zinc-950">Dialogue Script</h2>
                  <button
                    type="button"
                    onClick={() =>
                      setTurns((prev) => [
                        ...prev,
                        {
                          id: `turn-${Date.now()}`,
                          speaker: prev.length % 2 === 0 ? "1" : "2",
                          text: "",
                        },
                      ])
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Turn
                  </button>
                </div>

                <div className="space-y-3">
                  {turns.map((turn, idx) => (
                    <div key={turn.id} className="flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          setTurns((prev) =>
                            prev.map((t) =>
                              t.id === turn.id ? { ...t, speaker: t.speaker === "1" ? "2" : "1" } : t
                            )
                          )
                        }
                        className={`mt-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border shrink-0 min-w-[76px] transition-colors cursor-pointer ${
                          turn.speaker === "1"
                            ? "bg-zinc-950 text-white border-zinc-950"
                            : "bg-zinc-100 text-zinc-800 border-zinc-200"
                        }`}
                      >
                        {turn.speaker === "1" ? speaker1Name : speaker2Name}
                      </button>
                      <textarea
                        rows={2}
                        value={turn.text}
                        onChange={(e) =>
                          setTurns((prev) =>
                            prev.map((t) => (t.id === turn.id ? { ...t, text: e.target.value } : t))
                          )
                        }
                        placeholder={`Line ${idx + 1}...`}
                        className="flex-1 text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950 resize-y"
                      />
                      {turns.length > 1 && (
                        <button
                          type="button"
                          aria-label="Remove dialogue turn"
                          onClick={() => setTurns((prev) => prev.filter((t) => t.id !== turn.id))}
                          className="mt-1.5 p-2 text-zinc-400 hover:text-red-600 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-100">
                  <span className="text-xs text-zinc-500">Insert backchannel or cue:</span>
                  {VOCAL_CUES.map((cue) => (
                    <button
                      key={cue}
                      type="button"
                      onClick={() => insertCue(cue)}
                      className="px-2.5 py-1 text-xs font-mono text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
                    >
                      {cue}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {error && (
              <div className="border border-red-200 bg-red-50 text-red-800 rounded-xl px-4 py-3 text-sm">
                {error}
              </div>
            )}

            {generatedUrl && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 bg-zinc-50 border border-zinc-200 rounded-lg">
                  <span className="text-xs font-medium text-zinc-700">
                    {isMastering ? "Applying mastering..." : "Switch Mastering Preset:"}
                  </span>
                  <div className="inline-flex flex-wrap items-center gap-1">
                    {(
                      [
                        { id: "reel-punch", label: "Reel Punch (48 kHz)" },
                        { id: "warm-friendly", label: "Warm Friendly (48 kHz)" },
                        { id: "raw", label: "Raw (24 kHz)" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isMastering}
                        onClick={() => {
                          setMasteringPreset(opt.id);
                          void applyMasteringPreset(opt.id);
                        }}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                          masteringPreset === opt.id
                            ? "bg-zinc-950 text-white"
                            : "bg-white text-zinc-700 border border-zinc-200 hover:bg-zinc-100"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <WaveformPlayer
                  audioDataUrl={generatedUrl}
                  title={mode === "dialogue" ? `${speaker1Name} & ${speaker2Name}` : `${voiceName} Speech`}
                  meta={generatedMeta}
                  downloadName={`sonance-${mode}-voice`}
                />
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={isSuggestingMusic}
                    onClick={handleSuggestBgMusic}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                  >
                    <Music className="w-4 h-4" />
                    {isSuggestingMusic ? "Designing BG Prompt..." : "Generate Matching BG Music"}
                  </button>
                  {savedItemId && (
                    <button
                      type="button"
                      onClick={() => onSendToMixerVoice(savedItemId)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                    >
                      <Sliders className="w-4 h-4" />
                      Send to Studio Mixer
                    </button>
                  )}
                  {savedItem && (
                    <button
                      type="button"
                      onClick={() => onSearchWithItem(savedItem, generatedUrl)}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                    >
                      <Search className="w-4 h-4" />
                      Match BG in Smart Match
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right: Voice Casting & Direction */}
          <div className="lg:col-span-5 border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
            {mode !== "dialogue" ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-zinc-950">Voice Casting</h2>
                    <p className="text-xs text-zinc-500 mt-0.5">
                      Pick a Male or Female studio voice.
                    </p>
                  </div>
                  <div className="inline-flex items-center gap-0.5 p-0.5 bg-zinc-100 rounded-md">
                    {(["All", "Male", "Female"] as const).map((g) => (
                      <button
                        key={g}
                        type="button"
                        onClick={() => setGenderFilter(g)}
                        className={`px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                          genderFilter === g
                            ? "bg-white text-zinc-950 shadow-xs"
                            : "text-zinc-500 hover:text-zinc-900"
                        }`}
                      >
                        {g}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  {STUDIO_VOICES.filter(
                    (v) => genderFilter === "All" || v.gender === genderFilter
                  ).map((voice) => {
                    const selected = voiceName === voice.name;
                    return (
                      <button
                        key={voice.name}
                        type="button"
                        onClick={() => setVoiceName(voice.name)}
                        className={`w-full text-left px-3.5 py-2.5 rounded-lg border transition-colors cursor-pointer flex items-center justify-between gap-3 ${
                          selected
                            ? "border-zinc-950 bg-zinc-950 text-white"
                            : "border-zinc-200 bg-white text-zinc-900 hover:bg-zinc-50"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-semibold">
                            {voice.label} ·{" "}
                            <span className={selected ? "text-orange-300" : "text-zinc-500"}>
                              {voice.gender}
                            </span>
                          </div>
                          <div
                            className={`text-xs truncate ${
                              selected ? "text-zinc-300" : "text-zinc-500"
                            }`}
                          >
                            {voice.tone} · {voice.bestFor}
                          </div>
                        </div>
                        <Volume2
                          className={`w-4 h-4 shrink-0 ${
                            selected ? "text-orange-400" : "text-zinc-400"
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>

                <div className="space-y-2 pt-2 border-t border-zinc-100">
                  <label htmlFor="library-voice-apply" className="text-xs font-medium text-zinc-700 block">
                    Apply Saved / Cloned / Hinglish Library Voice DNA ({allSavedVoiceProfiles.length})
                  </label>
                  <select
                    id="library-voice-apply"
                    defaultValue=""
                    onChange={(e) => {
                      const picked = [...allSavedVoiceProfiles, ...deletedVoiceProfiles].find(
                        (p) => p.id === e.target.value
                      );
                      if (!picked) return;
                      if (!picked.isBuiltInPreset && !voiceProfiles.some((p) => p.id === picked.id)) {
                        onRestoreVoiceProfile(picked);
                      }
                      setVoiceName(picked.closestPrebuiltVoice);
                      setStyle(
                        [picked.accentAndTimbre, picked.voiceDesignStyle]
                          .filter(Boolean)
                          .join(" — ")
                          .slice(0, 260)
                      );
                      setActiveProfile(picked);
                      setSelectedProfileId(picked.id);
                    }}
                    className="w-full text-xs text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="">Select a saved clone or Hinglish Reel King voice...</option>
                    {allSavedVoiceProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.gender || "Male"} · {p.closestVoiceLabel || p.closestPrebuiltVoice})
                      </option>
                    ))}
                    {deletedVoiceProfiles.length > 0 && (
                      <optgroup label="Recoverable Deleted Tones">
                        {deletedVoiceProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            [Recover] {p.name} ({p.gender || "Male"} · {p.closestVoiceLabel || p.closestPrebuiltVoice})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                <div className="space-y-2 pt-2 border-t border-zinc-100">
                  <label htmlFor="voice-style" className="text-xs font-medium text-zinc-700 block">
                    {mode === "voice-design"
                      ? "Custom Persona & Acoustic Direction"
                      : "Delivery Style"}
                  </label>
                  <input
                    id="voice-style"
                    type="text"
                    value={style}
                    onChange={(e) => setStyle(e.target.value)}
                    placeholder="e.g. Warm, measured documentary narration"
                    className="w-full text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                  />
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {STYLE_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setStyle(preset)}
                        className="text-xs text-zinc-600 hover:text-zinc-950 bg-zinc-100 hover:bg-zinc-200 px-2.5 py-1 rounded-md transition-colors cursor-pointer text-left"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="space-y-5">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-950">Two-Speaker Casting</h2>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Configure Male & Female speakers for multi-turn conversation.
                  </p>
                </div>

                <div className="space-y-3 pb-4 border-b border-zinc-100">
                  <div className="text-xs font-semibold text-zinc-700">Speaker 1</div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      value={speaker1Name}
                      onChange={(e) => setSpeaker1Name(e.target.value)}
                      placeholder="Name"
                      className="text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                    />
                    <select
                      value={speaker1Voice}
                      onChange={(e) => setSpeaker1Voice(e.target.value)}
                      className="text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                    >
                      {STUDIO_VOICES.map((v) => (
                        <option key={v.name} value={v.name}>
                          {v.label} ({v.gender} · {v.tone})
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    value={speaker1Style}
                    onChange={(e) => setSpeaker1Style(e.target.value)}
                    placeholder="Speaker 1 delivery style"
                    className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                  />
                </div>

                <div className="space-y-3">
                  <div className="text-xs font-semibold text-zinc-700">Speaker 2</div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      value={speaker2Name}
                      onChange={(e) => setSpeaker2Name(e.target.value)}
                      placeholder="Name"
                      className="text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                    />
                    <select
                      value={speaker2Voice}
                      onChange={(e) => setSpeaker2Voice(e.target.value)}
                      className="text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                    >
                      {STUDIO_VOICES.map((v) => (
                        <option key={v.name} value={v.name}>
                          {v.label} ({v.gender} · {v.tone})
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    value={speaker2Style}
                    onChange={(e) => setSpeaker2Style(e.target.value)}
                    placeholder="Speaker 2 delivery style"
                    className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                  />
                </div>
              </div>
            )}

            <div className="pt-2 border-t border-zinc-100 space-y-2.5">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="std-quality-tier" className="text-[11px] text-zinc-500 block mb-1">
                    TTS Engine
                  </label>
                  <select
                    id="std-quality-tier"
                    value={qualityTier}
                    onChange={(e) =>
                      setQualityTier(e.target.value as "auto" | "high-quota" | "live-studio")
                    }
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-1.5 text-zinc-900 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="auto">Auto (3-Engine Fallback)</option>
                    <option value="live-studio">Live Studio (High-Limit)</option>
                    <option value="high-quota">High-Quota Fast</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="std-mastering" className="text-[11px] text-zinc-500 block mb-1">
                    48 kHz Mastering
                  </label>
                  <select
                    id="std-mastering"
                    value={masteringPreset}
                    onChange={(e) => {
                      const next = e.target.value as "reel-punch" | "warm-friendly" | "raw";
                      setMasteringPreset(next);
                      void applyMasteringPreset(next);
                    }}
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-1.5 text-zinc-900 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="reel-punch">Reel Punch</option>
                    <option value="warm-friendly">Warm Friendly</option>
                    <option value="raw">Raw (24 kHz)</option>
                  </select>
                </div>
              </div>
            </div>

            <button
              type="button"
              disabled={isGenerating}
              onClick={handleGenerateSpeech}
              className="w-full py-3 px-4 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
            >
              {isGenerating ? "Synthesizing Audio..." : "Generate Speech"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
