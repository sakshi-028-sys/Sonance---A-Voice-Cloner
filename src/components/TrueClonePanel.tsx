import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileAudio,
  Lock,
  Mic,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react";
import {
  type AcousticEvaluationReport,
  type ClonedGenerationHistoryEntry,
  type ClonedSpeakerConditioning,
  type ClonedVoiceProfile,
  type GenerationDiagnostics,
  type LibraryItem,
  type LocalCloneModelId,
  type LocalEngineConfig,
  type PronunciationEntry,
  type SpeechBlock,
  type VoiceMasteringPreset,
} from "../types/studio";
import { concatenateAudioSegmentsWav, masterVoiceWav } from "../utils/audioMixer";
import {
  deleteAudioDataUrl,
  fileToBase64,
  formatDuration,
  getAudioDataUrl,
  loadPronunciationDictionary,
  saveAudioDataUrl,
  savePronunciationDictionary,
  stripDataUrlPrefix,
} from "../utils/audioStorage";
import {
  analyzeReferenceAudio,
  compareAudioAcoustics,
  mergeMultiReferenceClips,
  preprocessReferenceAudio,
  type ReferenceAudioAnalysis,
} from "../utils/referencePreprocess";
import {
  buildExplicitTransliterationPreview,
  detectScriptProfile,
  normalizeNarrationScript,
} from "../utils/scriptNormalizer";
import {
  formatMicError,
  startMicRecording,
  type ActiveMicSession,
} from "../utils/micRecorder";
import { safeFetchJson } from "../utils/apiClient";
import type { BrowserProgressEvent } from "../utils/browserCloneEngine";
import {
  getBrowserCacheStatusesClient,
  probeBrowserHardwareClient,
  synthesizeBrowserCloneClient,
  transcribeAudioLocalClient,
  verifySpeakerIdentityClient,
} from "../utils/browserCloneClient";
import {
  BROWSER_CLONE_MODELS,
  isBrowserNativeModelId,
  type BrowserCloneModelId,
  type BrowserHardwareCapabilities,
  type BrowserModelCacheStatus,
} from "../utils/browserCloneModels";
import type { SeedTrueClonePayload } from "./VoiceStudioView";
import { CanvasWaveform } from "./CanvasWaveform";
import { WaveformPlayer } from "./WaveformPlayer";

interface TrueClonePanelProps {
  library: LibraryItem[];
  clonedVoices: ClonedVoiceProfile[];
  localEngineConfig: LocalEngineConfig;
  seedTrueClone?: SeedTrueClonePayload | null;
  onClearSeedTrueClone?: () => void;
  onUpdateLocalEngineConfig?: (next: LocalEngineConfig) => void;
  onSaveClonedVoice: (profile: ClonedVoiceProfile) => void;
  onDeleteClonedVoice: (id: string) => void;
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onSendToMixerVoice: (itemId: string) => void;
  onRecordDiagnostic: (entry: GenerationDiagnostics) => void;
  onOpenEngineSetup: () => void;
}

function computeDataUrlSignature(dataUrl: string): string {
  const b64 = stripDataUrlPrefix(dataUrl).base64;
  // Full-buffer dual 32-bit FNV-1a + DJB2 hash (never samples/skips bytes)
  let fnv = 2166136261;
  let djb = 5381;
  for (let i = 0; i < b64.length; i++) {
    const ch = b64.charCodeAt(i);
    fnv ^= ch;
    fnv = Math.imul(fnv, 16777619);
    djb = Math.imul(djb, 33) ^ ch;
  }
  return `ref-${(fnv >>> 0).toString(16).padStart(8, "0")}${(djb >>> 0).toString(16).padStart(8, "0")}-${b64.length}`;
}

const LONG_SCRIPT_QUEUE_KEY = "sonance_long_script_queue_v1";

interface LongScriptChunk {
  id: string;
  index: number;
  text: string;
  status: "pending" | "running" | "done" | "failed";
  audioStorageKey?: string;
  durationSec?: number;
  error?: string;
}

function splitScriptIntoChunks(text: string, maxChars = 220): string[] {
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return [];
  const rawSentences = cleaned
    .split(/(?<=[.!?।|])\s+|\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let buf = "";
  for (const sent of rawSentences) {
    if (sent.length > maxChars) {
      if (buf) {
        chunks.push(buf);
        buf = "";
      }
      const words = sent.split(/\s+/);
      let line = "";
      for (const w of words) {
        if ((line + " " + w).trim().length > maxChars && line) {
          chunks.push(line.trim());
          line = w;
        } else {
          line = (line + " " + w).trim();
        }
      }
      if (line) chunks.push(line.trim());
      continue;
    }
    const candidate = buf ? `${buf} ${sent}` : sent;
    if (candidate.length > maxChars && buf) {
      chunks.push(buf);
      buf = sent;
    } else {
      buf = candidate;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function loadSavedLongQueue(): LongScriptChunk[] {
  try {
    const raw = localStorage.getItem(LONG_SCRIPT_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c) => c && typeof c.id === "string" && typeof c.text === "string")
      .map((c) => ({
        ...c,
        status: c.status === "running" ? "pending" : c.status,
      }));
  } catch {
    return [];
  }
}

function getModelVersionLabel(modelId: LocalCloneModelId): string {
  if (isBrowserNativeModelId(modelId)) {
    return BROWSER_CLONE_MODELS[modelId].upstreamRepo;
  }
  return `${modelId} (python-self-hosted)`;
}

interface LocalCloneResponse {
  request_id?: string;
  requestId?: string;
  job_id?: string;
  model_id: string;
  model_version?: string;
  provider?: string;
  engine_label?: string;
  audio_base64: string;
  mime_type?: string;
  sample_rate?: number;
  native_sample_rate?: number;
  duration_ms?: number;
  language_used?: string;
}

function extractCloneErrorDetail(parsed: Record<string, unknown>, fallback: string): string {
  const detail = parsed.detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (detail && typeof detail === "object") {
    const obj = detail as Record<string, unknown>;
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.request_id ? `${obj.error} (Request ID: ${String(obj.request_id)})` : obj.error;
    }
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
  }
  if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
  return fallback;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    return false;
  }
}

export async function invokeLocalCloneGenerate(
  config: LocalEngineConfig,
  payload: {
    model_id: LocalCloneModelId;
    text: string;
    reference_wav_base64: string;
    reference_mime_type: string;
    reference_transcript?: string;
    language: string;
    exaggeration: number;
    cfg_weight: number;
    sync?: boolean;
  }
): Promise<LocalCloneResponse> {
  const base = config.backendUrl.trim().replace(/\/+$/, "");
  if (!base) {
    throw new Error(
      "Local cloning backend URL is empty. Open Engine Setup & Diagnostics to set http://127.0.0.1:8000 or your remote HTTPS backend."
    );
  }

  // Loopback local Python backend supports browser direct CORS calls cleanly even on static builds
  if (isLoopbackUrl(base)) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.authToken?.trim()) {
      headers.Authorization = `Bearer ${config.authToken.trim()}`;
    }
    let res: Response;
    try {
      res = await fetch(`${base}/clone/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
    } catch {
      throw new Error(
        `Cannot reach local Python cloning backend at ${base}. Run ./start.sh (or python-backend) and verify connection in Engine Setup.`
      );
    }
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text || "{}") as Record<string, unknown>;
    } catch {
      throw new Error(`Cloning backend returned invalid JSON (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      throw new Error(
        extractCloneErrorDetail(parsed, `Cloning backend error HTTP ${res.status}`)
      );
    }
    return parsed as unknown as LocalCloneResponse;
  }

  // Remote HTTPS backend goes via SSRF-protected Express/Netlify proxy
  return safeFetchJson<LocalCloneResponse>("/api/local-clone/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      backendUrl: base,
      authToken: config.authToken?.trim() || undefined,
      payload,
    }),
  });
}

export function TrueClonePanel({
  library,
  clonedVoices,
  localEngineConfig,
  seedTrueClone,
  onClearSeedTrueClone,
  onUpdateLocalEngineConfig,
  onSaveClonedVoice,
  onDeleteClonedVoice,
  onAddLibraryItem,
  onSendToMixerVoice,
  onRecordDiagnostic,
  onOpenEngineSetup,
}: TrueClonePanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const importBundleRef = useRef<HTMLInputElement | null>(null);
  const micSessionRef = useRef<ActiveMicSession | null>(null);
  const micTimerRef = useRef<number | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);
  const lastSeedNonceRef = useRef<number>(0);

  // Selected Saved Cloned Voice
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    clonedVoices[0]?.id || ""
  );
  const selectedProfile = clonedVoices.find((v) => v.id === selectedProfileId) || null;

  // Draft / New Reference Capture State
  const [selectedLibraryClipId, setSelectedLibraryClipId] = useState<string>("");
  const [draftSourceLibraryItemId, setDraftSourceLibraryItemId] = useState<string>("");
  const [rawDataUrl, setRawDataUrl] = useState<string>("");
  const [rawMimeType, setRawMimeType] = useState<string>("audio/wav");
  const [sourceFileName, setSourceFileName] = useState<string>("");
  const [processedDataUrl, setProcessedDataUrl] = useState<string>("");
  const [processedBase64, setProcessedBase64] = useState<string>("");
  const [refAnalysis, setRefAnalysis] = useState<ReferenceAudioAnalysis | null>(null);
  const [activeReferencePreviewUrl, setActiveReferencePreviewUrl] = useState<string>("");
  const [trimStartSec, setTrimStartSec] = useState<number>(0);
  const [trimEndSec, setTrimEndSec] = useState<number>(0);
  const [trimSilence, setTrimSilence] = useState<boolean>(true);
  const [noiseReduction, setNoiseReduction] = useState<boolean>(false);
  const [extraRefClips, setExtraRefClips] = useState<
    Array<{ id: string; fileName: string; dataUrl: string }>
  >([]);
  const [isMergingClips, setIsMergingClips] = useState<boolean>(false);
  const extraClipInputRef = useRef<HTMLInputElement | null>(null);

  const [profileName, setProfileName] = useState<string>("");
  const [referenceTranscript, setReferenceTranscript] = useState<string>("");
  const [transcriptSource, setTranscriptSource] = useState<
    "none" | "transcribed" | "user-edited"
  >("none");
  const [authorizedConfirmed, setAuthorizedConfirmed] = useState<boolean>(false);
  const [languageHint, setLanguageHint] = useState<"auto" | "hi" | "en" | "hinglish">("hinglish");
  const [preferredModel, setPreferredModel] = useState<LocalCloneModelId>(
    localEngineConfig.preferredModel
  );
  const [fidelityMode, setFidelityMode] = useState<
    "maximum-reference-fidelity" | "custom-delivery"
  >("maximum-reference-fidelity");
  const [customDeliveryNotes, setCustomDeliveryNotes] = useState<string>("");
  const [exaggeration, setExaggeration] = useState<number>(
    localEngineConfig.exaggeration ?? 0.5
  );
  const [cfgWeight, setCfgWeight] = useState<number>(localEngineConfig.cfgWeight ?? 0.5);

  const [isRecordingMic, setIsRecordingMic] = useState(false);
  const [micSeconds, setMicSeconds] = useState(0);
  const [isPreprocessing, setIsPreprocessing] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isGeneratingAudition, setIsGeneratingAudition] = useState(false);
  const [auditionUrl, setAuditionUrl] = useState<string>("");
  const [editingNameId, setEditingNameId] = useState<string | null>(null);
  const [editingNameValue, setEditingNameValue] = useState<string>("");
  const [captureError, setCaptureError] = useState<string>("");
  const [captureNotice, setCaptureNotice] = useState<string>("");

  // Permanent Speaker Identity Lock (enforced ON in True Voice Clone — zero preset fallback)
  const speakerIdentityLock = true;
  const [masteringPreset, setMasteringPreset] =
    useState<VoiceMasteringPreset>("raw-reference");
  const [targetSampleRate, setTargetSampleRate] = useState<24000 | 48000>(
    localEngineConfig.targetSampleRate || 24000
  );
  const [lufsTarget, setLufsTarget] = useState<-16 | -14 | -18>(
    localEngineConfig.lufsTarget || -16
  );
  const [noiseReduceOutput, setNoiseReduceOutput] = useState<boolean>(
    Boolean(localEngineConfig.noiseReduceOutput)
  );
  const [scriptLayout, setScriptLayout] = useState<"single" | "blocks">("single");
  const [singleScript, setSingleScript] = useState<string>(
    "Namaste dosto, aaj hum ek real reference voice clone test kar rahe hain — bilkul natural cadence aur clear pronunciation ke saath."
  );
  const [blocks, setBlocks] = useState<SpeechBlock[]>([
    {
      id: "tc-blk-1",
      text: "Namaste dosto, aaj ka breakdown seedha point par shuru karte hain.",
      style: "",
      pauseAfterMs: 350,
    },
    {
      id: "tc-blk-2",
      text: "Is second block mein hum ₹2,500 aur 95% accuracy wale numbers clearly bol kar check karenge.",
      style: "",
      pauseAfterMs: 400,
    },
  ]);

  // Hindi/Hinglish Tooling & Dictionary State
  const [dictionary, setDictionary] = useState<PronunciationEntry[]>(() =>
    loadPronunciationDictionary()
  );
  const [showDictPanel, setShowDictPanel] = useState<boolean>(false);
  const [newTerm, setNewTerm] = useState<string>("");
  const [newSpoken, setNewSpoken] = useState<string>("");
  const [newCategory, setNewCategory] = useState<"brand" | "character" | "term">("brand");
  const [translitPreview, setTranslitPreview] = useState<{
    original: string;
    preview: string;
    count: number;
  } | null>(null);

  // Generated Output, Browser Runtime Progress & Verification
  const [hwCaps, setHwCaps] = useState<BrowserHardwareCapabilities | null>(null);
  const [cacheStatuses, setCacheStatuses] = useState<BrowserModelCacheStatus[]>([]);
  const [browserProgress, setBrowserProgress] = useState<BrowserProgressEvent | null>(null);
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [isApplyingMastering, setIsApplyingMastering] = useState<boolean>(false);
  const [activeBlockGeneratingId, setActiveBlockGeneratingId] = useState<string | null>(null);
  const [genError, setGenError] = useState<{
    message: string;
    requestId?: string;
    engine?: string;
  } | null>(null);
  const [rawOutputAudioUrl, setRawOutputAudioUrl] = useState<string>("");
  const [outputAudioUrl, setOutputAudioUrl] = useState<string>("");
  const [outputItem, setOutputItem] = useState<LibraryItem | null>(null);
  const [outputMeta, setOutputMeta] = useState<{
    engineLabel: string;
    modelId: string;
    modelVersion: string;
    nativeSampleRate: number;
    outputSampleRate: number;
    isUpsampled: boolean;
    requestId: string;
    durationSec: number;
    speakerName: string;
  } | null>(null);
  const [isComparingAcoustics, setIsComparingAcoustics] = useState<boolean>(false);
  const [acousticReport, setAcousticReport] = useState<AcousticEvaluationReport | null>(null);
  const [scriptCadenceCheck, setScriptCadenceCheck] = useState<{
    wordCount: number;
    estimatedWpm: number;
    status: "normal" | "warning";
    note: string;
  } | null>(null);

  // 3-Way A/B Playback Exclusive Coordination
  const [abCmdKey, setAbCmdKey] = useState<number>(0);
  const [abActiveSlot, setAbActiveSlot] = useState<"ref" | "raw" | "master" | null>(null);
  const [abCmdSlot, setAbCmdSlot] = useState<{
    slot: "ref" | "raw" | "master";
    action: "play" | "pause";
    key: number;
  } | null>(null);

  // Long-Script Auto-Chunking Queue (> 220 chars, localStorage checkpoints)
  const [longQueue, setLongQueue] = useState<LongScriptChunk[]>(() => loadSavedLongQueue());
  const [longQueueActive, setLongQueueActive] = useState<boolean>(false);
  const [longQueueError, setLongQueueError] = useState<string>("");

  useEffect(() => {
    try {
      localStorage.setItem(LONG_SCRIPT_QUEUE_KEY, JSON.stringify(longQueue));
    } catch {
      // ignore storage quota errors
    }
  }, [longQueue]);

  const handleAbPlayStateChange = (slot: "ref" | "raw" | "master", playing: boolean) => {
    if (playing) {
      if (abActiveSlot && abActiveSlot !== slot) {
        const nextKey = abCmdKey + 1;
        setAbCmdKey(nextKey);
        setAbCmdSlot({ slot: abActiveSlot, action: "pause", key: nextKey });
      }
      setAbActiveSlot(slot);
    } else if (abActiveSlot === slot) {
      setAbActiveSlot(null);
    }
  };

  const getAbPauseCommand = (slot: "ref" | "raw" | "master") =>
    abCmdSlot && abCmdSlot.slot === slot
      ? { key: abCmdSlot.key, action: abCmdSlot.action }
      : null;

  const executionRuntime = localEngineConfig.executionRuntime || "browser-native";
  const activeBrowserModelId: BrowserCloneModelId = isBrowserNativeModelId(
    selectedProfile?.preferredModel || localEngineConfig.preferredModel
  )
    ? ((selectedProfile?.preferredModel && isBrowserNativeModelId(selectedProfile.preferredModel)
        ? selectedProfile.preferredModel
        : localEngineConfig.preferredModel) as BrowserCloneModelId)
    : hwCaps?.recommendedModel || "browser-chatterbox-multilingual";

  useEffect(() => {
    setPreferredModel(
      selectedProfile?.preferredModel || localEngineConfig.preferredModel
    );
  }, [localEngineConfig.preferredModel, selectedProfile?.preferredModel]);

  const refreshHardwareAndCache = async () => {
    try {
      const [probe, statuses] = await Promise.all([
        probeBrowserHardwareClient(),
        getBrowserCacheStatusesClient(),
      ]);
      setHwCaps(probe);
      setCacheStatuses(statuses);
    } catch {
      // ignore probe issues
    }
  };

  useEffect(() => {
    void refreshHardwareAndCache();
  }, []);

  useEffect(() => {
    if (!selectedProfileId && !rawDataUrl && !captureError && clonedVoices.length > 0) {
      setSelectedProfileId(clonedVoices[0].id);
    }
  }, [clonedVoices, selectedProfileId, rawDataUrl, captureError]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedProfile) {
      setActiveReferencePreviewUrl("");
      return;
    }
    void getAudioDataUrl(selectedProfile.referenceAudioId).then((url) => {
      if (!cancelled) {
        setActiveReferencePreviewUrl(url || "");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedProfile]);

  useEffect(() => {
    savePronunciationDictionary(dictionary);
  }, [dictionary]);

  // Cleanup mic timer & active inference abort on unmount
  useEffect(() => {
    return () => {
      if (micTimerRef.current) window.clearInterval(micTimerRef.current);
      if (micSessionRef.current) micSessionRef.current.cancel();
      if (activeAbortRef.current) activeAbortRef.current.abort();
    };
  }, []);

  const selectSavedProfile = (cv: ClonedVoiceProfile) => {
    setSelectedProfileId(cv.id);
    setSelectedLibraryClipId("");
    setDraftSourceLibraryItemId("");
    setRawDataUrl("");
    setProcessedDataUrl("");
    setProcessedBase64("");
    setRefAnalysis(null);
    setAuditionUrl("");
    setCaptureError("");
    setGenError(null);
    setLanguageHint(cv.languageHint || "hinglish");
    setFidelityMode(cv.fidelityMode || "maximum-reference-fidelity");
    setPreferredModel(cv.preferredModel);
    if (cv.pronunciationEntries && cv.pronunciationEntries.length > 0) {
      setDictionary(cv.pronunciationEntries);
    }
    if (
      executionRuntime === "browser-native" &&
      isBrowserNativeModelId(cv.preferredModel) &&
      localEngineConfig.preferredModel !== cv.preferredModel
    ) {
      onUpdateLocalEngineConfig?.({
        ...localEngineConfig,
        preferredModel: cv.preferredModel,
      });
    }
    // Clear previous speaker's output so audio from another speaker is never shown under this profile
    if (outputItem && outputItem.clonedVoiceId !== cv.id) {
      setRawOutputAudioUrl("");
      setOutputAudioUrl("");
      setOutputItem(null);
      setOutputMeta(null);
      setScriptCadenceCheck(null);
    }
    setAcousticReport(cv.lastEvaluation || null);
    setCaptureNotice(
      `Locked speaker identity to "${cv.name}" (${cv.sourceFileName} · ${cv.preferredModel}).`
    );
  };

  const handleSelectBrowserModel = (nextModel: BrowserCloneModelId) => {
    setPreferredModel(nextModel);
    onUpdateLocalEngineConfig?.({
      ...localEngineConfig,
      executionRuntime: "browser-native",
      preferredModel: nextModel,
    });
    if (selectedProfile) {
      onSaveClonedVoice({
        ...selectedProfile,
        preferredModel: nextModel,
        modelVersion: getModelVersionLabel(nextModel),
        updatedAt: Date.now(),
      });
    }
  };

  const handleCancelGeneration = () => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    setBrowserProgress(null);
    setActiveBlockGeneratingId(null);
    setIsGenerating(false);
    setIsGeneratingAudition(false);
  };

  const loadReferenceDataUrl = async (
    dataUrl: string,
    fileName: string,
    mimeType: string,
    opts?: {
      libraryItemId?: string;
      transcriptHint?: string;
      replaceProfileName?: boolean;
    }
  ) => {
    setCaptureError("");
    setCaptureNotice("");
    setGenError(null);
    setAuditionUrl("");
    setRawOutputAudioUrl("");
    setOutputAudioUrl("");
    setOutputItem(null);
    setOutputMeta(null);
    setAcousticReport(null);
    setScriptCadenceCheck(null);
    // Deselect any older saved speaker profile so the user never generates the wrong voice by accident
    setSelectedProfileId("");
    setDraftSourceLibraryItemId(opts?.libraryItemId || "");
    setRawDataUrl(dataUrl);
    setSourceFileName(fileName);
    setRawMimeType(mimeType);
    if (opts?.replaceProfileName || !profileName.trim()) {
      setProfileName(fileName.replace(/\.[^.]+$/, ""));
    }
    if (typeof opts?.transcriptHint === "string") {
      setReferenceTranscript(opts.transcriptHint);
      setTranscriptSource(opts.transcriptHint.trim() ? "user-edited" : "none");
    }
    setIsPreprocessing(true);
    try {
      const { analysis } = await analyzeReferenceAudio(dataUrl);
      setRefAnalysis(analysis);
      setTrimStartSec(analysis.silenceTrimStartSec);
      setTrimEndSec(analysis.silenceTrimEndSec || analysis.durationSec);
      const prep = await preprocessReferenceAudio(dataUrl, {
        trimStartSec: analysis.silenceTrimStartSec,
        trimEndSec: analysis.silenceTrimEndSec || analysis.durationSec,
        noiseReduction,
        targetSampleRate: 24000,
      });
      setProcessedDataUrl(prep.wavDataUrl);
      setProcessedBase64(prep.wavBase64);
      setRefAnalysis(prep.analysis);
      setCaptureNotice(
        `Loaded real reference audio "${fileName}" (${prep.speechDurationSec.toFixed(1)}s speech · ${prep.analysis.estimatedPitchHz} Hz F0). Confirm permission & click "Save Cloned Voice" to lock identity.`
      );
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Could not analyze reference audio.");
    } finally {
      setIsPreprocessing(false);
    }
  };

  useEffect(() => {
    if (!seedTrueClone) return;
    if (lastSeedNonceRef.current === seedTrueClone.nonce) return;
    lastSeedNonceRef.current = seedTrueClone.nonce;

    if (seedTrueClone.action === "load-cloned-profile") {
      const match = clonedVoices.find((cv) => cv.id === seedTrueClone.clonedVoiceId);
      if (match) {
        selectSavedProfile(match);
      } else {
        setSelectedProfileId(seedTrueClone.clonedVoiceId);
      }
      onClearSeedTrueClone?.();
      return;
    }

    if (seedTrueClone.action === "load-library-audio") {
      setSelectedLibraryClipId(seedTrueClone.libraryItemId || "");
      if (seedTrueClone.missingAudioError) {
        setSelectedProfileId("");
        setRawDataUrl("");
        setProcessedDataUrl("");
        setProcessedBase64("");
        setRefAnalysis(null);
        setCaptureError(seedTrueClone.missingAudioError);
        onClearSeedTrueClone?.();
        return;
      }
      if (seedTrueClone.dataUrl) {
        void loadReferenceDataUrl(
          seedTrueClone.dataUrl,
          seedTrueClone.fileName,
          seedTrueClone.mimeType || "audio/wav",
          {
            libraryItemId: seedTrueClone.libraryItemId,
            transcriptHint: seedTrueClone.transcriptHint,
            replaceProfileName: true,
          }
        ).finally(() => {
          onClearSeedTrueClone?.();
        });
      } else {
        onClearSeedTrueClone?.();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedTrueClone]);

  const handleFileSelected = async (file?: File) => {
    if (!file) return;
    setCaptureError("");
    setSelectedLibraryClipId("");
    try {
      const { dataUrl } = await fileToBase64(file);
      await loadReferenceDataUrl(dataUrl, file.name, file.type || "audio/mpeg", {
        replaceProfileName: true,
        transcriptHint: "",
      });
    } catch {
      setCaptureError("Failed to read uploaded reference file.");
    }
  };

  const handleToggleMic = async () => {
    if (isRecordingMic) {
      if (micTimerRef.current) {
        window.clearInterval(micTimerRef.current);
        micTimerRef.current = null;
      }
      setIsRecordingMic(false);
      const session = micSessionRef.current;
      micSessionRef.current = null;
      if (!session) return;
      try {
        const rec = await session.stop();
        setSelectedLibraryClipId("");
        await loadReferenceDataUrl(rec.dataUrl, rec.fileName, rec.mimeType, {
          replaceProfileName: true,
          transcriptHint: "",
        });
      } catch (err) {
        setCaptureError(formatMicError(err));
      }
      return;
    }

    setCaptureError("");
    try {
      const session = await startMicRecording();
      micSessionRef.current = session;
      setMicSeconds(0);
      setIsRecordingMic(true);
      micTimerRef.current = window.setInterval(() => {
        setMicSeconds((s) => s + 1);
      }, 1000);
    } catch (err) {
      setCaptureError(formatMicError(err));
    }
  };

  const handleReprocessTrim = async (forceAutoSilence = false) => {
    if (!rawDataUrl) return;
    setIsPreprocessing(true);
    setCaptureError("");
    try {
      const prep = await preprocessReferenceAudio(rawDataUrl, {
        trimStartSec: forceAutoSilence ? undefined : trimStartSec,
        trimEndSec: forceAutoSilence ? undefined : trimEndSec,
        trimSilence: forceAutoSilence || trimSilence,
        noiseReduction,
        targetSampleRate: 24000,
      });
      setProcessedDataUrl(prep.wavDataUrl);
      setProcessedBase64(prep.wavBase64);
      setRefAnalysis(prep.analysis);
      if (forceAutoSilence) {
        setTrimStartSec(prep.analysis.silenceTrimStartSec);
        setTrimEndSec(prep.analysis.silenceTrimEndSec);
      }
      setCaptureNotice(
        `Preprocessed clean 24 kHz mono WAV (${prep.durationSec.toFixed(1)}s total, ${prep.speechDurationSec.toFixed(1)}s active speech).`
      );
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Failed to preprocess reference.");
    } finally {
      setIsPreprocessing(false);
    }
  };

  const handleAddExtraClip = async (file?: File) => {
    if (!file) return;
    setCaptureError("");
    if (extraRefClips.length >= 2) {
      setCaptureError("Up to 3 reference clips total can be merged for one speaker.");
      return;
    }
    try {
      const { dataUrl } = await fileToBase64(file);
      setExtraRefClips((prev) => [
        ...prev,
        { id: `xclip-${Date.now().toString(36)}`, fileName: file.name, dataUrl },
      ]);
      setCaptureNotice(
        `Added "${file.name}" for multi-clip speaker merge. Click "Merge Reference Clips" to combine up to 3 same-speaker recordings.`
      );
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Could not load extra clip.");
    }
  };

  const handleMergeReferenceClips = async () => {
    const primaryUrl = rawDataUrl || processedDataUrl;
    if (!primaryUrl || extraRefClips.length === 0) {
      setCaptureError("Add at least one extra clip of the same speaker before merging.");
      return;
    }
    setIsMergingClips(true);
    setCaptureError("");
    try {
      const merged = await mergeMultiReferenceClips(
        [primaryUrl, ...extraRefClips.map((c) => c.dataUrl)],
        {
          trimSilence,
          noiseReduction,
          targetSampleRate: 24000,
        }
      );
      setProcessedDataUrl(merged.wavDataUrl);
      setProcessedBase64(merged.wavBase64);
      setRefAnalysis(merged.analysis);
      setTrimStartSec(0);
      setTrimEndSec(merged.durationSec);
      const count = 1 + extraRefClips.length;
      setCaptureNotice(
        `Merged ${count} reference clips into one clean 24 kHz mono WAV (${merged.durationSec.toFixed(1)}s total, ${merged.speechDurationSec.toFixed(1)}s active speech).`
      );
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Could not merge reference clips.");
    } finally {
      setIsMergingClips(false);
    }
  };

  const handleTranscribeReference = async () => {
    const srcUrl = processedDataUrl || rawDataUrl;
    if (!srcUrl) {
      setCaptureError("Upload or record reference audio first.");
      return;
    }
    setIsTranscribing(true);
    setCaptureError("");
    try {
      const res = await transcribeAudioLocalClient(srcUrl, {
        languageHint,
        preferWebGpu: hwCaps?.webGpuSupported ?? true,
        onProgress: (ev) => setBrowserProgress(ev),
      });
      if (res.text && res.text.trim()) {
        setReferenceTranscript(res.text.trim());
        setTranscriptSource("transcribed");
        setCaptureNotice(
          `On-device Whisper transcribed reference speech (${res.modelId}, ${(res.elapsedMs / 1000).toFixed(1)}s). Review and edit if needed.`
        );
      } else {
        setCaptureNotice(
          "No speech words detected automatically. Type the spoken transcript manually if using Expert Python IndicF5."
        );
      }
    } catch (err) {
      setCaptureError(
        err instanceof Error
          ? err.message
          : "On-device Whisper transcription failed. You can still clone without a transcript using Browser ONNX models."
      );
    } finally {
      setBrowserProgress(null);
      setIsTranscribing(false);
    }
  };

  const resolveModelForProfile = (prof?: ClonedVoiceProfile | null): LocalCloneModelId => {
    const useExpertPython = executionRuntime === "expert-python-server";
    if (useExpertPython) {
      if (prof && !isBrowserNativeModelId(prof.preferredModel)) {
        return prof.preferredModel;
      }
      if (!isBrowserNativeModelId(localEngineConfig.preferredModel)) {
        return localEngineConfig.preferredModel;
      }
      return "chatterbox-multilingual";
    }
    if (prof && isBrowserNativeModelId(prof.preferredModel)) {
      return prof.preferredModel;
    }
    return activeBrowserModelId;
  };

  const handleSaveClonedVoiceProfile = async (alsoAudition = false) => {
    setCaptureError("");
    if (!processedDataUrl && !rawDataUrl) {
      setCaptureError("Upload or record an authorized reference voice recording first.");
      return;
    }
    if (!authorizedConfirmed) {
      setCaptureError(
        "Confirm voice ownership or commercial cloning permission before creating this voice profile."
      );
      return;
    }
    if (refAnalysis && refAnalysis.speechDurationSec < 1.5) {
      setCaptureError(
        `Insufficient clean speech (${refAnalysis.speechDurationSec.toFixed(1)}s detected). Minimum 1.5s of clean speech is required.`
      );
      return;
    }

    const prepUrl = processedDataUrl || rawDataUrl;
    const prepB64 = processedBase64 || stripDataUrlPrefix(prepUrl).base64;
    const now = Date.now();
    const profileId = `cv-${now}`;
    const refAudioId = `${profileId}-ref`;
    await saveAudioDataUrl(refAudioId, prepUrl);
    if (rawDataUrl && rawDataUrl !== prepUrl) {
      await saveAudioDataUrl(`${profileId}-raw`, rawDataUrl);
    }

    const effectiveModel: LocalCloneModelId =
      executionRuntime === "expert-python-server"
        ? !isBrowserNativeModelId(preferredModel)
          ? preferredModel
          : "chatterbox-multilingual"
        : isBrowserNativeModelId(preferredModel)
          ? preferredModel
          : activeBrowserModelId;

    const conditioningMethod: ClonedSpeakerConditioning["conditioningMethod"] =
      executionRuntime === "expert-python-server"
        ? "python-reference-wav"
        : effectiveModel === "browser-chatterbox-multilingual"
          ? "speech-encoder-latents"
          : "mimi-speaker-latents";

    const speakerConditioning: ClonedSpeakerConditioning = {
      sampleRate: 24000,
      speechDurationSec: refAnalysis?.speechDurationSec || 4,
      estimatedPitchHz: refAnalysis?.estimatedPitchHz || 0,
      snrDb: refAnalysis?.snrDb ?? 25,
      referenceHash: computeDataUrlSignature(prepUrl),
      conditioningMethod,
    };

    const newProfile: ClonedVoiceProfile = {
      id: profileId,
      name: profileName.trim() || sourceFileName.replace(/\.[^.]+$/, "") || "Cloned Voice",
      createdAt: now,
      updatedAt: now,
      sourceFileName: sourceFileName || "reference-voice.wav",
      sourceMimeType: "audio/wav",
      sourceLibraryItemId: draftSourceLibraryItemId || undefined,
      referenceAudioId: refAudioId,
      rawReferenceAudioId: rawDataUrl && rawDataUrl !== prepUrl ? `${profileId}-raw` : undefined,
      durationSec: refAnalysis?.durationSec || 5,
      speechDurationSec: refAnalysis?.speechDurationSec || 4,
      trimStartSec,
      trimEndSec,
      sampleRate: 24000,
      snrDb: refAnalysis?.snrDb ?? 25,
      clippingRatio: refAnalysis?.clippingRatio ?? 0,
      silenceTrimmed: trimSilence,
      noiseReductionApplied: noiseReduction,
      multiSpeakerWarning: Boolean(refAnalysis?.multiSpeakerWarning),
      musicRiskWarning: Boolean(refAnalysis?.musicRiskWarning),
      qualityStatus: refAnalysis?.qualityStatus || "good",
      qualityWarnings: refAnalysis?.qualityWarnings || [],
      referenceTranscript: referenceTranscript.trim(),
      transcriptSource,
      authorizedOwnerConfirmed: true,
      languageHint,
      preferredModel: effectiveModel,
      modelVersion: getModelVersionLabel(effectiveModel),
      speakerConditioning,
      pronunciationEntries: [...dictionary],
      fidelityMode,
      customDeliveryNotes: customDeliveryNotes.trim() || undefined,
      generationHistory: [],
      lastEvaluation: null,
    };

    onSaveClonedVoice(newProfile);
    setSelectedProfileId(profileId);
    setActiveReferencePreviewUrl(prepUrl);
    setDraftSourceLibraryItemId("");
    setSelectedLibraryClipId("");
    setRawDataUrl("");
    setProcessedDataUrl("");
    setProcessedBase64("");
    setRefAnalysis(null);
    setCaptureNotice(
      `Saved & locked speaker "${newProfile.name}" (${newProfile.preferredModel} · ${speakerConditioning.referenceHash}).`
    );

    if (alsoAudition) {
      await handleGenerateAudition(newProfile, prepB64);
    }
  };

  const handleGenerateAudition = async (
    targetProfile?: ClonedVoiceProfile,
    overrideBase64?: string
  ) => {
    const prof = targetProfile || selectedProfile;
    const refDataUrl =
      (overrideBase64 ? `data:audio/wav;base64,${overrideBase64}` : "") ||
      (prof ? await getAudioDataUrl(prof.referenceAudioId) : "") ||
      processedDataUrl ||
      rawDataUrl;
    if (!refDataUrl) {
      setCaptureError("Reference audio buffer not found for audition.");
      return;
    }

    const useExpertPython = executionRuntime === "expert-python-server";
    const modelToRun: LocalCloneModelId = resolveModelForProfile(prof);

    const refTranscript = (prof?.referenceTranscript ?? referenceTranscript).trim();
    if (useExpertPython && modelToRun === "indicf5" && !refTranscript) {
      setCaptureError(
        "AI4Bharat IndicF5 requires the verbatim reference transcript before synthesis. Transcribe or enter the reference text above."
      );
      return;
    }

    setIsGeneratingAudition(true);
    setCaptureError("");
    const abortCtrl = new AbortController();
    activeAbortRef.current = abortCtrl;
    const started = performance.now();
    try {
      const langPref = prof?.languageHint || languageHint;
      const auditionLine =
        langPref === "hi" || modelToRun === "browser-pocket-hindi"
          ? "नमस्ते, यह मेरी सेव की हुई क्लोन आवाज़ का एक छोटा ऑडिशन टेस्ट है।"
          : "Hello, this is a quick audition sample using my saved reference voice identity.";

      let wavDataUrl = "";
      let diagEngineId: string = modelToRun;
      let diagLabel: string = modelToRun;
      let diagProvider = useExpertPython ? "Self-Hosted Python Backend" : "In-Browser ONNX / WebGPU";

      if (useExpertPython) {
        const { base64: refB64 } = stripDataUrlPrefix(refDataUrl);
        const res = await invokeLocalCloneGenerate(localEngineConfig, {
          model_id: modelToRun,
          text: auditionLine,
          reference_wav_base64: refB64,
          reference_mime_type: "audio/wav",
          reference_transcript: refTranscript,
          language: langPref === "hi" ? "hi" : "en",
          exaggeration:
            (prof?.fidelityMode || fidelityMode) === "maximum-reference-fidelity"
              ? 0.45
              : exaggeration,
          cfg_weight:
            (prof?.fidelityMode || fidelityMode) === "maximum-reference-fidelity"
              ? 0.55
              : cfgWeight,
          sync: true,
        });
        wavDataUrl = `data:${res.mime_type || "audio/wav"};base64,${res.audio_base64}`;
        diagEngineId = res.model_id;
        diagLabel = res.engine_label || res.model_id;
      } else {
        const bRes = await synthesizeBrowserCloneClient({
          modelId: modelToRun as BrowserCloneModelId,
          text: auditionLine,
          language: langPref === "hi" ? "hi" : langPref === "en" ? "en" : "hinglish",
          referenceWavDataUrl: refDataUrl,
          exaggeration:
            (prof?.fidelityMode || fidelityMode) === "maximum-reference-fidelity"
              ? 0.45
              : exaggeration,
          preferWebGpu: hwCaps?.webGpuSupported ?? true,
          onProgress: (ev) => setBrowserProgress(ev),
          signal: abortCtrl.signal,
        });
        wavDataUrl = bRes.wavDataUrl;
        diagEngineId = bRes.modelId;
        diagLabel = `${bRes.modelLabel} (${bRes.executionProvider.toUpperCase()})`;
        diagProvider = `Browser ${bRes.executionProvider.toUpperCase()} ONNX`;
        void refreshHardwareAndCache();
      }

      setAuditionUrl(wavDataUrl);
      if (prof) {
        const audId = `${prof.id}-audition`;
        await saveAudioDataUrl(audId, wavDataUrl);
        onSaveClonedVoice({ ...prof, auditionAudioId: audId, updatedAt: Date.now() });
      }
      onRecordDiagnostic({
        requestId: `aud-${Date.now().toString(36)}`,
        timestamp: Date.now(),
        engineId: diagEngineId,
        engineLabel: diagLabel,
        engineCategory: "local-true-clone",
        provider: diagProvider,
        modelVersion: diagEngineId,
        localVsCloud: useExpertPython ? "local" : "browser",
        supportsReferenceCloning: true,
        languagesSupported: "Hindi / Hinglish / English",
        knownRequestLimits: useExpertPython
          ? "Local hardware & concurrency limited"
          : "Unlimited browser synthesis — local GPU/CPU bound",
        status: "success",
        durationMs: Math.round(performance.now() - started),
        nativeSampleRate: 24000,
        outputSampleRate: 24000,
        isUpsampled: false,
      });
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      const msg = isAbort
        ? "Audition cancelled by user."
        : err instanceof Error
          ? err.message
          : "Audition generation failed.";
      setCaptureError(msg);
      onRecordDiagnostic({
        requestId: `aud-err-${Date.now().toString(36)}`,
        timestamp: Date.now(),
        engineId: modelToRun,
        engineLabel: modelToRun,
        engineCategory: "local-true-clone",
        provider: useExpertPython ? "Self-Hosted Python Backend" : "Browser ONNX / WebGPU",
        modelVersion: modelToRun,
        localVsCloud: useExpertPython ? "local" : "browser",
        supportsReferenceCloning: true,
        languagesSupported: "Hindi / Hinglish / English",
        knownRequestLimits: "No API quota limits",
        status: isAbort ? "cancelled" : "failed",
        durationMs: Math.round(performance.now() - started),
        nativeSampleRate: 24000,
        outputSampleRate: 24000,
        isUpsampled: false,
        errorMessage: msg,
      });
    } finally {
      activeAbortRef.current = null;
      setBrowserProgress(null);
      setIsGeneratingAudition(false);
    }
  };

  const handleDuplicateClonedVoice = async (profile: ClonedVoiceProfile) => {
    const srcUrl = await getAudioDataUrl(profile.referenceAudioId);
    if (!srcUrl) return;
    const now = Date.now();
    const copyId = `cv-${now}`;
    const copyRefId = `${copyId}-ref`;
    await saveAudioDataUrl(copyRefId, srcUrl);
    onSaveClonedVoice({
      ...profile,
      id: copyId,
      name: `${profile.name} (Copy)`,
      createdAt: now,
      updatedAt: now,
      referenceAudioId: copyRefId,
      auditionAudioId: undefined,
      lastEvaluation: null,
    });
    setSelectedProfileId(copyId);
  };

  const handleExportClonedProfile = async (profile: ClonedVoiceProfile) => {
    const wavDataUrl = await getAudioDataUrl(profile.referenceAudioId);
    const bundle = {
      format: "sonance-cloned-voice-v1",
      exportedAt: new Date().toISOString(),
      profile,
      referenceWavDataUrl: wavDataUrl,
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${profile.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.sonance-voice.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportClonedProfile = async (file?: File) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as {
        format?: string;
        profile?: ClonedVoiceProfile;
        referenceWavDataUrl?: string;
      };
      if (!parsed.profile || !parsed.referenceWavDataUrl) {
        setCaptureError("Invalid voice profile bundle JSON.");
        return;
      }
      const importedId = `cv-${Date.now()}`;
      const importedRefId = `${importedId}-ref`;
      await saveAudioDataUrl(importedRefId, parsed.referenceWavDataUrl);
      const restored: ClonedVoiceProfile = {
        ...parsed.profile,
        id: importedId,
        referenceAudioId: importedRefId,
        updatedAt: Date.now(),
      };
      onSaveClonedVoice(restored);
      setSelectedProfileId(importedId);
      setCaptureNotice(`Imported cloned voice "${restored.name}".`);
    } catch {
      setCaptureError("Could not import voice profile bundle.");
    }
  };

  const runSpeakerVerification = async (
    prof: ClonedVoiceProfile,
    generatedWavUrl: string,
    spokenText?: string,
    generatedDurationSec?: number
  ) => {
    if (!generatedWavUrl) return;
    setIsComparingAcoustics(true);
    try {
      const refUrl = await getAudioDataUrl(prof.referenceAudioId);
      if (!refUrl) return;
      if (spokenText && generatedDurationSec && generatedDurationSec > 0.2) {
        const words = spokenText.trim().split(/\s+/).filter(Boolean).length;
        const estWpm = Math.round((words / generatedDurationSec) * 60);
        const normalPace = words <= 2 || (estWpm >= 65 && estWpm <= 250);
        setScriptCadenceCheck({
          wordCount: words,
          estimatedWpm: estWpm,
          status: normalPace ? "normal" : "warning",
          note: normalPace
            ? `${words} words in ${generatedDurationSec.toFixed(1)}s (~${estWpm} WPM)`
            : `${words} words in ${generatedDurationSec.toFixed(1)}s (~${estWpm} WPM — unusually ${estWpm < 65 ? "slow" : "fast"})`,
        });
      }
      const [report, wespeaker] = await Promise.all([
        compareAudioAcoustics(refUrl, generatedWavUrl),
        verifySpeakerIdentityClient(refUrl, generatedWavUrl, (ev) =>
          setBrowserProgress(ev)
        ).catch(() => null),
      ]);
      const combinedReport: AcousticEvaluationReport = {
        ...report,
        speakerEmbeddingSimilarityPct: wespeaker ? wespeaker.similarityPct : null,
        speakerVerificationModel: wespeaker ? wespeaker.modelId : undefined,
        speakerRawCosine: wespeaker ? wespeaker.rawCosine : undefined,
        speakerBandLabel: wespeaker ? wespeaker.bandLabel : undefined,
        sameSpeakerTypicalRange: wespeaker ? wespeaker.sameSpeakerTypicalRange : undefined,
        differentSpeakerTypicalRange: wespeaker
          ? wespeaker.differentSpeakerTypicalRange
          : undefined,
        honestCalibrationNote: wespeaker ? wespeaker.honestCalibrationNote : undefined,
        methodSummary: wespeaker
          ? `WeSpeaker ResNet34-LM raw cosine ${wespeaker.rawCosine.toFixed(3)} (${wespeaker.bandLabel}) + ${report.methodSummary}`
          : report.methodSummary,
      };
      setAcousticReport(combinedReport);
      onSaveClonedVoice({ ...prof, lastEvaluation: combinedReport, updatedAt: Date.now() });
    } catch (err) {
      setGenError({
        message: err instanceof Error ? err.message : "Could not run speaker verification.",
      });
    } finally {
      setBrowserProgress(null);
      setIsComparingAcoustics(false);
    }
  };

  const synthesizeForProfileAndText = async (
    prof: ClonedVoiceProfile,
    rawText: string,
    customStyle?: string,
    signal?: AbortSignal
  ): Promise<{
    rawWavUrl: string;
    dataUrl: string;
    durationSec: number;
    nativeSampleRate: number;
    outputSampleRate: number;
    isUpsampled: boolean;
    modelId: string;
    modelVersion: string;
    engineLabel: string;
    languageUsed: string;
    requestId: string;
    warnings?: string[];
  }> => {
    const refUrl = await getAudioDataUrl(prof.referenceAudioId);
    if (!refUrl) {
      throw new Error(
        `Reference WAV audio for "${prof.name}" is missing from browser IndexedDB. Re-upload reference audio or import the profile bundle.`
      );
    }

    const useExpertPython = executionRuntime === "expert-python-server";
    // Honor the profile's own saved cloning model strictly
    const modelToUse: LocalCloneModelId = resolveModelForProfile(prof);

    if (useExpertPython && modelToUse === "indicf5" && !prof.referenceTranscript.trim()) {
      throw new Error(
        `AI4Bharat IndicF5 requires a verbatim reference transcript for "${prof.name}". Edit the voice profile transcript or switch engine.`
      );
    }

    const effectiveDict =
      prof.pronunciationEntries && prof.pronunciationEntries.length > 0
        ? prof.pronunciationEntries
        : dictionary;
    const norm = normalizeNarrationScript(rawText, {
      applyPronunciationDictionary: true,
      expandNumbersAndCurrency: true,
      expandAbbreviations: true,
      dictionary: effectiveDict,
    });
    const scriptProfile = detectScriptProfile(norm.normalizedText);
    const langForEngine: "hi" | "en" | "hinglish" =
      prof.languageHint === "hi" || scriptProfile.recommendedLangTag === "hi"
        ? "hi"
        : scriptProfile.recommendedLangTag === "hinglish"
          ? "hinglish"
          : "en";

    const useMaxFidelity = prof.fidelityMode === "maximum-reference-fidelity";
    const started = performance.now();
    void customStyle;

    let rawWavUrl = "";
    let resModelId = modelToUse as string;
    const resModelVersion = prof.modelVersion || getModelVersionLabel(modelToUse);
    let resEngineLabel = modelToUse as string;
    let resProvider = useExpertPython ? "Self-Hosted Python Backend" : "Browser ONNX / WebGPU";
    let resNativeRate = 24000;
    let resLangUsed: string = langForEngine;
    let reqId = `clone-${Date.now().toString(36)}`;
    let resWarnings: string[] = [];

    if (useExpertPython) {
      const { base64: refB64 } = stripDataUrlPrefix(refUrl);
      const res = await invokeLocalCloneGenerate(localEngineConfig, {
        model_id: modelToUse,
        text: norm.normalizedText,
        reference_wav_base64: refB64,
        reference_mime_type: "audio/wav",
        reference_transcript: prof.referenceTranscript,
        language: langForEngine === "hinglish" ? "hi" : langForEngine,
        exaggeration: useMaxFidelity ? 0.45 : exaggeration,
        cfg_weight: useMaxFidelity ? 0.55 : cfgWeight,
        sync: true,
      });
      rawWavUrl = `data:${res.mime_type || "audio/wav"};base64,${res.audio_base64}`;
      resModelId = res.model_id;
      resEngineLabel = res.engine_label || res.provider || res.model_id;
      resNativeRate = res.native_sample_rate || res.sample_rate || 24000;
      resLangUsed = res.language_used || langForEngine;
      reqId = res.request_id || res.requestId || reqId;
    } else {
      const bRes = await synthesizeBrowserCloneClient({
        modelId: modelToUse as BrowserCloneModelId,
        text: norm.normalizedText,
        language: langForEngine,
        referenceWavDataUrl: refUrl,
        exaggeration: useMaxFidelity ? 0.45 : exaggeration,
        preferWebGpu: hwCaps?.webGpuSupported ?? true,
        onProgress: (ev) => setBrowserProgress(ev),
        signal,
      });
      rawWavUrl = bRes.wavDataUrl;
      resModelId = bRes.modelId;
      resEngineLabel = `${bRes.modelLabel} (${bRes.executionProvider.toUpperCase()})`;
      resProvider = `Browser ${bRes.executionProvider.toUpperCase()} ONNX`;
      resNativeRate = bRes.sampleRate;
      resLangUsed = bRes.languageUsed || langForEngine;
      resWarnings = bRes.warnings;
      void refreshHardwareAndCache();
    }

    // Never pass rateCalibration or pitchSemitones — mastering only polishes dynamics/EQ while locking speaker pitch & timing
    const mastered = await masterVoiceWav(rawWavUrl, masteringPreset, {
      targetSampleRate,
      lufsTarget,
      noiseReduce: noiseReduceOutput,
    });

    onRecordDiagnostic({
      requestId: reqId,
      timestamp: Date.now(),
      engineId: resModelId,
      engineLabel: resEngineLabel,
      engineCategory: "local-true-clone",
      provider: resProvider,
      modelVersion: resModelVersion,
      localVsCloud: useExpertPython ? "local" : "browser",
      supportsReferenceCloning: true,
      languagesSupported: "Hindi / Hinglish / English",
      knownRequestLimits: useExpertPython
        ? "Local hardware & concurrency limited"
        : "Unlimited browser synthesis — offline ready once cached",
      status: "success",
      durationMs: Math.round(performance.now() - started),
      nativeSampleRate: mastered.nativeSampleRate,
      outputSampleRate: mastered.outputSampleRate,
      isUpsampled: mastered.isUpsampled,
    });

    return {
      rawWavUrl,
      dataUrl: mastered.dataUrl,
      durationSec: mastered.durationSec,
      nativeSampleRate: resNativeRate || mastered.nativeSampleRate,
      outputSampleRate: mastered.outputSampleRate,
      isUpsampled: mastered.isUpsampled,
      modelId: resModelId,
      modelVersion: resModelVersion,
      engineLabel: resEngineLabel,
      languageUsed: resLangUsed,
      requestId: reqId,
      warnings: resWarnings,
    };
  };

  const handleSwitchMasteringPreset = async (nextPreset: VoiceMasteringPreset) => {
    setMasteringPreset(nextPreset);
    if (!rawOutputAudioUrl || !selectedProfile || !outputMeta) return;
    setIsApplyingMastering(true);
    setGenError(null);
    try {
      const mastered = await masterVoiceWav(rawOutputAudioUrl, nextPreset, {
        targetSampleRate,
        lufsTarget,
        noiseReduce: noiseReduceOutput,
      });
      setOutputAudioUrl(mastered.dataUrl);
      setOutputMeta((prev) =>
        prev
          ? {
              ...prev,
              outputSampleRate: mastered.outputSampleRate,
              isUpsampled: mastered.outputSampleRate > prev.nativeSampleRate,
              durationSec: mastered.durationSec,
            }
          : prev
      );
      if (outputItem) {
        const updatedItem: LibraryItem = {
          ...outputItem,
          durationSec: mastered.durationSec,
          outputSampleRate: mastered.outputSampleRate,
          subtitle: `${outputMeta.engineLabel} · ${mastered.outputSampleRate / 1000} kHz (${nextPreset}) · ${formatDuration(mastered.durationSec)}`,
          tags: [
            ...outputItem.tags.filter(
              (t) =>
                t !== "raw-reference" &&
                t !== "studio-pure" &&
                t !== "reel-punch" &&
                t !== "warm-friendly"
            ),
            nextPreset,
          ],
        };
        setOutputItem(updatedItem);
        await onAddLibraryItem(updatedItem, mastered.dataUrl);
      }
      await runSpeakerVerification(
        selectedProfile,
        mastered.dataUrl,
        outputItem?.promptOrTranscript,
        mastered.durationSec
      );
    } catch (err) {
      setGenError({
        message: err instanceof Error ? err.message : "Failed to switch mastering preset.",
      });
    } finally {
      setIsApplyingMastering(false);
    }
  };

  const handleGenerateSingle = async () => {
    setGenError(null);
    if (!selectedProfile) {
      setGenError({
        message:
          rawDataUrl || processedDataUrl
            ? `Click "Save Cloned Voice" in Step 1 first to lock "${profileName || sourceFileName || "your clip"}" before generating.`
            : "Select or create a saved Cloned Voice in Step 1 first.",
      });
      return;
    }
    if (!singleScript.trim()) {
      setGenError({ message: "Enter a script to synthesize." });
      return;
    }
    setIsGenerating(true);
    setAcousticReport(null);
    setScriptCadenceCheck(null);
    const abortCtrl = new AbortController();
    activeAbortRef.current = abortCtrl;
    const started = performance.now();
    try {
      const result = await synthesizeForProfileAndText(
        selectedProfile,
        singleScript,
        undefined,
        abortCtrl.signal
      );
      setRawOutputAudioUrl(result.rawWavUrl);
      setOutputAudioUrl(result.dataUrl);
      if (result.warnings && result.warnings.length > 0) {
        setCaptureNotice(result.warnings.join(" "));
      }
      const itemId = `voice-clone-${Date.now()}`;
      const newItem: LibraryItem = {
        id: itemId,
        kind: "voice",
        trackRole: "voice",
        title: `${selectedProfile.name} — Voice Clone`,
        subtitle: `${result.engineLabel} · ${result.outputSampleRate / 1000} kHz${result.isUpsampled ? " (Upsampled)" : " Native"} · ${formatDuration(result.durationSec)}`,
        promptOrTranscript: singleScript.trim(),
        tags: ["voice", "true-clone", result.modelId, masteringPreset],
        createdAt: Date.now(),
        durationSec: result.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        clonedVoiceId: selectedProfile.id,
        engineUsed: result.modelId,
        nativeSampleRate: result.nativeSampleRate,
        outputSampleRate: result.outputSampleRate,
      };
      await onAddLibraryItem(newItem, result.dataUrl);
      setOutputItem(newItem);
      setOutputMeta({
        engineLabel: result.engineLabel,
        modelId: result.modelId,
        modelVersion: result.modelVersion,
        nativeSampleRate: result.nativeSampleRate,
        outputSampleRate: result.outputSampleRate,
        isUpsampled: result.isUpsampled,
        requestId: result.requestId,
        durationSec: result.durationSec,
        speakerName: selectedProfile.name,
      });

      const historyEntry: ClonedGenerationHistoryEntry = {
        id: `hist-${Date.now().toString(36)}`,
        timestamp: Date.now(),
        scriptSnippet: singleScript.trim().slice(0, 110),
        language: result.languageUsed,
        modelId: result.modelId as LocalCloneModelId,
        modelVersion: result.modelVersion,
        executionProvider: result.engineLabel,
        durationSec: result.durationSec,
        masteringPreset,
        libraryItemId: itemId,
      };
      const updatedProfile: ClonedVoiceProfile = {
        ...selectedProfile,
        updatedAt: Date.now(),
        generationHistory: [historyEntry, ...(selectedProfile.generationHistory || [])].slice(
          0,
          25
        ),
      };
      onSaveClonedVoice(updatedProfile);
      void runSpeakerVerification(
        updatedProfile,
        result.dataUrl,
        singleScript.trim(),
        result.durationSec
      );
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      const msg = isAbort
        ? "Generation cancelled cleanly."
        : err instanceof Error
          ? err.message
          : "True voice clone generation failed.";
      const reqId = `err-${Date.now().toString(36)}`;
      const modelUsed = resolveModelForProfile(selectedProfile);
      setGenError({
        message:
          !isAbort
            ? `${msg} (Speaker Identity Lock prevented automatic fallback to generic preset voices.)`
            : msg,
        requestId: reqId,
        engine: modelUsed,
      });
      onRecordDiagnostic({
        requestId: reqId,
        timestamp: Date.now(),
        engineId: modelUsed,
        engineLabel: modelUsed,
        engineCategory: "local-true-clone",
        provider: executionRuntime === "browser-native" ? "Browser ONNX / WebGPU" : "Self-Hosted Python Backend",
        modelVersion: getModelVersionLabel(modelUsed),
        localVsCloud: executionRuntime === "browser-native" ? "browser" : "local",
        supportsReferenceCloning: true,
        languagesSupported: "Hindi / Hinglish / English",
        knownRequestLimits: "No API quota limits",
        status: isAbort ? "cancelled" : "failed",
        durationMs: Math.round(performance.now() - started),
        nativeSampleRate: 24000,
        outputSampleRate: targetSampleRate,
        isUpsampled: targetSampleRate !== 24000,
        errorMessage: msg,
      });
    } finally {
      activeAbortRef.current = null;
      setBrowserProgress(null);
      setIsGenerating(false);
    }
  };

  const handleGenerateSingleBlock = async (blockId: string) => {
    setGenError(null);
    const blk = blocks.find((b) => b.id === blockId);
    if (!blk || !blk.text.trim()) {
      setGenError({ message: "Block text is empty." });
      return;
    }
    const assignedProfile = selectedProfile;
    if (!assignedProfile) {
      setGenError({ message: "Select a saved Cloned Voice first." });
      return;
    }
    setActiveBlockGeneratingId(blockId);
    const abortCtrl = new AbortController();
    activeAbortRef.current = abortCtrl;
    try {
      const res = await synthesizeForProfileAndText(
        assignedProfile,
        blk.text,
        blk.style,
        abortCtrl.signal
      );
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === blockId
            ? {
                ...b,
                lastAudioDataUrl: res.rawWavUrl,
                lastDurationSec: res.durationSec,
                lastEngineUsed: res.engineLabel,
              }
            : b
        )
      );
    } catch (err) {
      setGenError({
        message: err instanceof Error ? err.message : "Block synthesis failed.",
        engine: resolveModelForProfile(assignedProfile),
      });
    } finally {
      activeAbortRef.current = null;
      setBrowserProgress(null);
      setActiveBlockGeneratingId(null);
    }
  };

  const handleGenerateAllAndMerge = async (resumePendingOnly = false) => {
    setGenError(null);
    const nonEmpty = blocks.filter((b) => b.text.trim().length > 0);
    if (nonEmpty.length === 0) {
      setGenError({ message: "Add text to at least one screenplay block." });
      return;
    }
    if (!selectedProfile) {
      setGenError({ message: "Select or save a Cloned Voice in Step 1 first." });
      return;
    }

    setIsGenerating(true);
    setAcousticReport(null);
    setScriptCadenceCheck(null);
    const abortCtrl = new AbortController();
    activeAbortRef.current = abortCtrl;

    try {
      const segmentList: Array<{ audioDataUrl: string; pauseAfterMs: number }> = [];
      let lastEngine = resolveModelForProfile(selectedProfile) as string;
      let lastModelId = lastEngine;
      let lastModelVersion =
        selectedProfile.modelVersion || getModelVersionLabel(resolveModelForProfile(selectedProfile));
      let lastLangUsed: string = selectedProfile.languageHint || "hinglish";
      let lastReq = "";
      let lastNativeRate = 24000;

      const updatedBlocks = [...blocks];
      for (const blk of nonEmpty) {
        if (abortCtrl.signal.aborted) {
          throw new DOMException("Screenplay generation paused by user.", "AbortError");
        }
        const assignedProfile = selectedProfile;

        if (resumePendingOnly && blk.lastAudioDataUrl) {
          lastEngine = blk.lastEngineUsed || lastEngine;
          segmentList.push({
            audioDataUrl: blk.lastAudioDataUrl,
            pauseAfterMs: blk.pauseAfterMs ?? 300,
          });
          continue;
        }

        setActiveBlockGeneratingId(blk.id);
        const res = await synthesizeForProfileAndText(
          assignedProfile,
          blk.text,
          blk.style,
          abortCtrl.signal
        );
        lastEngine = res.engineLabel;
        lastModelId = res.modelId;
        lastModelVersion = res.modelVersion;
        lastLangUsed = res.languageUsed;
        lastReq = res.requestId;
        lastNativeRate = res.nativeSampleRate;
        const idx = updatedBlocks.findIndex((x) => x.id === blk.id);
        if (idx >= 0) {
          updatedBlocks[idx] = {
            ...updatedBlocks[idx],
            lastAudioDataUrl: res.rawWavUrl,
            lastDurationSec: res.durationSec,
            lastEngineUsed: res.engineLabel,
          };
          setBlocks([...updatedBlocks]);
        }
        segmentList.push({
          audioDataUrl: res.rawWavUrl,
          pauseAfterMs: blk.pauseAfterMs ?? 300,
        });
      }
      setActiveBlockGeneratingId(null);

      const rawMerged = await concatenateAudioSegmentsWav(segmentList, 24000);
      const mastered = await masterVoiceWav(rawMerged.dataUrl, masteringPreset, {
        targetSampleRate,
        lufsTarget,
        noiseReduce: noiseReduceOutput,
      });
      setRawOutputAudioUrl(rawMerged.dataUrl);
      setOutputAudioUrl(mastered.dataUrl);
      const mergedText = nonEmpty.map((b) => b.text.trim()).join("\n");
      const itemId = `voice-screenplay-${Date.now()}`;
      const newItem: LibraryItem = {
        id: itemId,
        kind: "voice",
        trackRole: "voice",
        title: `${selectedProfile.name} — Multi-Block Clone (${nonEmpty.length} blocks)`,
        subtitle: `${lastEngine} · ${mastered.outputSampleRate / 1000} kHz${mastered.isUpsampled ? " (Upsampled)" : " Native"} · ${formatDuration(mastered.durationSec)}`,
        promptOrTranscript: mergedText,
        tags: ["voice", "true-clone", "screenplay", lastModelId, masteringPreset],
        createdAt: Date.now(),
        durationSec: mastered.durationSec,
        mimeType: "audio/wav",
        hasAudio: true,
        clonedVoiceId: selectedProfile.id,
        engineUsed: lastModelId,
        nativeSampleRate: lastNativeRate,
        outputSampleRate: mastered.outputSampleRate,
      };
      await onAddLibraryItem(newItem, mastered.dataUrl);
      setOutputItem(newItem);
      setOutputMeta({
        engineLabel: lastEngine,
        modelId: lastModelId,
        modelVersion: lastModelVersion,
        nativeSampleRate: lastNativeRate,
        outputSampleRate: mastered.outputSampleRate,
        isUpsampled: mastered.outputSampleRate > lastNativeRate,
        requestId: lastReq || itemId,
        durationSec: mastered.durationSec,
        speakerName: selectedProfile.name,
      });

      const historyEntry: ClonedGenerationHistoryEntry = {
        id: `hist-${Date.now().toString(36)}`,
        timestamp: Date.now(),
        scriptSnippet: `[${nonEmpty.length} blocks] ${mergedText.slice(0, 95)}`,
        language: lastLangUsed,
        modelId: lastModelId as LocalCloneModelId,
        modelVersion: lastModelVersion,
        executionProvider: lastEngine,
        durationSec: mastered.durationSec,
        masteringPreset,
        libraryItemId: itemId,
      };
      const updatedProfile: ClonedVoiceProfile = {
        ...selectedProfile,
        updatedAt: Date.now(),
        generationHistory: [historyEntry, ...(selectedProfile.generationHistory || [])].slice(
          0,
          25
        ),
      };
      onSaveClonedVoice(updatedProfile);
      void runSpeakerVerification(
        updatedProfile,
        mastered.dataUrl,
        mergedText,
        mastered.durationSec
      );
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      setGenError({
        message: isAbort
          ? "Paused multi-block generation. Completed blocks are saved — click 'Resume Pending Blocks' to continue."
          : `${err instanceof Error ? err.message : "Multi-block cloning failed."} (Speaker Identity Lock prevented automatic preset substitution.)`,
        engine: resolveModelForProfile(selectedProfile),
      });
    } finally {
      activeAbortRef.current = null;
      setBrowserProgress(null);
      setActiveBlockGeneratingId(null);
      setIsGenerating(false);
    }
  };

  const handleClearLongQueue = async () => {
    for (const c of longQueue) {
      if (c.audioStorageKey) {
        await deleteAudioDataUrl(c.audioStorageKey).catch(() => null);
      }
    }
    setLongQueue([]);
    setLongQueueError("");
    try {
      localStorage.removeItem(LONG_SCRIPT_QUEUE_KEY);
    } catch {
      // ignore
    }
  };

  const runLongScriptQueue = async (
    initialQueue: LongScriptChunk[],
    retryOnlyChunkId?: string
  ) => {
    if (!selectedProfile) {
      setLongQueueError("Select or save a Cloned Voice in Step 1 first.");
      return;
    }
    setLongQueueError("");
    setGenError(null);
    setLongQueueActive(true);
    setIsGenerating(true);
    setAcousticReport(null);
    setScriptCadenceCheck(null);
    const abortCtrl = new AbortController();
    activeAbortRef.current = abortCtrl;

    let working = [...initialQueue];
    setLongQueue(working);

    try {
      let lastEngine = resolveModelForProfile(selectedProfile) as string;
      let lastModelId = lastEngine;
      let lastModelVersion =
        selectedProfile.modelVersion || getModelVersionLabel(resolveModelForProfile(selectedProfile));
      let lastLangUsed: string = selectedProfile.languageHint || "hinglish";
      let lastReq = "";
      let lastNativeRate = 24000;

      for (let i = 0; i < working.length; i++) {
        const chunk = working[i];
        const shouldRun = retryOnlyChunkId
          ? chunk.id === retryOnlyChunkId
          : chunk.status !== "done";
        if (!shouldRun) continue;

        if (abortCtrl.signal.aborted) {
          throw new DOMException("Long script queue paused.", "AbortError");
        }

        working = working.map((c) =>
          c.id === chunk.id ? { ...c, status: "running", error: undefined } : c
        );
        setLongQueue(working);

        try {
          const res = await synthesizeForProfileAndText(
            selectedProfile,
            chunk.text,
            undefined,
            abortCtrl.signal
          );
          const audioKey = `lsq-${chunk.id}`;
          await saveAudioDataUrl(audioKey, res.rawWavUrl);
          lastEngine = res.engineLabel;
          lastModelId = res.modelId;
          lastModelVersion = res.modelVersion;
          lastLangUsed = res.languageUsed;
          lastReq = res.requestId;
          lastNativeRate = res.nativeSampleRate;

          working = working.map((c) =>
            c.id === chunk.id
              ? {
                  ...c,
                  status: "done",
                  audioStorageKey: audioKey,
                  durationSec: res.durationSec,
                  error: undefined,
                }
              : c
          );
          setLongQueue(working);
        } catch (chunkErr) {
          if (chunkErr instanceof DOMException && chunkErr.name === "AbortError") {
            working = working.map((c) =>
              c.id === chunk.id ? { ...c, status: "pending" } : c
            );
            setLongQueue(working);
            throw chunkErr;
          }
          const msg =
            chunkErr instanceof Error ? chunkErr.message : "Chunk synthesis failed.";
          working = working.map((c) =>
            c.id === chunk.id ? { ...c, status: "failed", error: msg } : c
          );
          setLongQueue(working);
          setLongQueueError(
            `Chunk #${chunk.index + 1} failed: ${msg}. Click "Retry Failed Chunk" or "Resume Pending".`
          );
          return;
        }
      }

      // Stitch all completed chunks once every chunk is done
      if (working.length > 0 && working.every((c) => c.status === "done" && c.audioStorageKey)) {
        const segments: Array<{ audioDataUrl: string; pauseAfterMs: number }> = [];
        for (let i = 0; i < working.length; i++) {
          const wavUrl = await getAudioDataUrl(working[i].audioStorageKey!);
          if (!wavUrl) {
            setLongQueueError(
              `Audio for chunk #${i + 1} is missing from browser storage. Re-run that chunk.`
            );
            return;
          }
          segments.push({
            audioDataUrl: wavUrl,
            pauseAfterMs: i < working.length - 1 ? 260 : 0,
          });
        }

        const merged = await concatenateAudioSegmentsWav(segments, targetSampleRate);
        setRawOutputAudioUrl(merged.dataUrl);
        const mastered = await masterVoiceWav(merged.dataUrl, masteringPreset, {
          targetSampleRate,
          lufsTarget,
          noiseReduce: noiseReduceOutput,
        });
        setOutputAudioUrl(mastered.dataUrl);

        const fullText = working.map((c) => c.text).join(" ");
        const itemId = `voice-clone-long-${Date.now()}`;
        const newItem: LibraryItem = {
          id: itemId,
          kind: "voice",
          trackRole: "voice",
          title: `${selectedProfile.name} — Long Clone (${working.length} chunks)`,
          subtitle: `${lastEngine} · ${mastered.outputSampleRate / 1000} kHz · ${formatDuration(mastered.durationSec)}`,
          promptOrTranscript: fullText,
          tags: ["voice", "true-clone", "long-script", lastModelId, masteringPreset],
          createdAt: Date.now(),
          durationSec: mastered.durationSec,
          mimeType: "audio/wav",
          hasAudio: true,
          clonedVoiceId: selectedProfile.id,
          engineUsed: lastModelId,
          nativeSampleRate: lastNativeRate,
          outputSampleRate: mastered.outputSampleRate,
        };
        await onAddLibraryItem(newItem, mastered.dataUrl);
        setOutputItem(newItem);
        setOutputMeta({
          engineLabel: lastEngine,
          modelId: lastModelId,
          modelVersion: lastModelVersion,
          nativeSampleRate: lastNativeRate,
          outputSampleRate: mastered.outputSampleRate,
          isUpsampled: mastered.outputSampleRate > lastNativeRate,
          requestId: lastReq || itemId,
          durationSec: mastered.durationSec,
          speakerName: selectedProfile.name,
        });
        const historyEntry: ClonedGenerationHistoryEntry = {
          id: `hist-${Date.now().toString(36)}`,
          timestamp: Date.now(),
          scriptSnippet: `[${working.length} chunks] ${fullText.slice(0, 95)}`,
          language: lastLangUsed,
          modelId: lastModelId as LocalCloneModelId,
          modelVersion: lastModelVersion,
          executionProvider: lastEngine,
          durationSec: mastered.durationSec,
          masteringPreset,
          libraryItemId: itemId,
        };
        const updatedProfile: ClonedVoiceProfile = {
          ...selectedProfile,
          updatedAt: Date.now(),
          generationHistory: [historyEntry, ...(selectedProfile.generationHistory || [])].slice(
            0,
            25
          ),
        };
        onSaveClonedVoice(updatedProfile);
        void runSpeakerVerification(
          updatedProfile,
          mastered.dataUrl,
          fullText,
          mastered.durationSec
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setLongQueueError(
          "Long-script queue paused cleanly. Completed chunks are saved — click 'Resume Pending' to continue."
        );
      } else {
        setLongQueueError(
          err instanceof Error ? err.message : "Long-script queue encountered an error."
        );
      }
    } finally {
      activeAbortRef.current = null;
      setBrowserProgress(null);
      setLongQueueActive(false);
      setIsGenerating(false);
    }
  };

  const handleStartNewLongQueue = async () => {
    const parts = splitScriptIntoChunks(singleScript, 220);
    if (parts.length === 0) return;
    await handleClearLongQueue();
    const stamp = Date.now().toString(36);
    const created: LongScriptChunk[] = parts.map((text, index) => ({
      id: `${stamp}-${index}`,
      index,
      text,
      status: "pending",
    }));
    await runLongScriptQueue(created);
  };

  const handleEvaluateAcoustics = async () => {
    if (!selectedProfile || !outputAudioUrl) return;
    await runSpeakerVerification(
      selectedProfile,
      outputAudioUrl,
      outputItem?.promptOrTranscript,
      outputMeta?.durationSec
    );
  };

  const handleApplyNormalizationToScript = () => {
    const res = normalizeNarrationScript(singleScript, {
      applyPronunciationDictionary: true,
      expandNumbersAndCurrency: true,
      expandAbbreviations: true,
      dictionary,
    });
    setSingleScript(res.normalizedText);
    setCaptureNotice(
      res.changesApplied.length > 0
        ? res.changesApplied.join(" · ")
        : "Script already normalized for TTS."
    );
  };

  const handlePreviewTransliteration = () => {
    const res = buildExplicitTransliterationPreview(singleScript);
    setTranslitPreview({
      original: singleScript,
      preview: res.previewText,
      count: res.replacedCount,
    });
  };

  const scriptDetect = detectScriptProfile(singleScript);
  const voiceLibraryItems = library.filter((i) => i.hasAudio && i.kind !== "music");
  const activeCacheStatus = cacheStatuses.find((s) => s.modelId === activeBrowserModelId);
  const pendingBlockCount = blocks.filter((b) => b.text.trim() && !b.lastAudioDataUrl).length;
  const renderedBlockCount = blocks.filter((b) => b.text.trim() && Boolean(b.lastAudioDataUrl)).length;

  return (
    <div className="space-y-6">
      {/* Architecture & Integrity Banner */}
      <div className="border border-zinc-200 bg-white rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs font-mono uppercase tracking-wider text-orange-600">
            {executionRuntime === "browser-native"
              ? "Browser-Native WebGPU / ONNX Runtime (Zero Server Install)"
              : "Expert Mode — Self-Hosted Python Server"}
          </div>
          <h2 className="text-lg font-semibold text-zinc-950">
            True Voice Clone — Direct Reference Identity Synthesis
          </h2>
          <p className="text-xs text-zinc-600 max-w-3xl">
            {executionRuntime === "browser-native"
              ? "Generates speech conditioned directly on your authorized reference voice inside your browser using ONNX / WebGPU with persistent offline weight caching. Zero Python install, zero API fees or daily quotas; never substitutes preset voices when locked."
              : "Running in Expert Python Server mode. Generates speech on your self-hosted Python backend."}
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenEngineSetup}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-zinc-900 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Wrench className="w-3.5 h-3.5" />
          Engine &amp; Cache ({executionRuntime === "browser-native" ? BROWSER_CLONE_MODELS[activeBrowserModelId].shortLabel : localEngineConfig.preferredModel})
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* LEFT COLUMN: Reference Capture + My Cloned Voices */}
        <div className="lg:col-span-5 space-y-5">
          {/* Step 1: Capture & Preprocess Reference */}
          <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-medium text-zinc-500">Step 1</div>
                <h3 className="text-sm font-semibold text-zinc-950">
                  Authorized Reference Audio
                </h3>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-900 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleMic()}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer tabular-nums ${
                    isRecordingMic
                      ? "bg-red-600 text-white hover:bg-red-700"
                      : "bg-zinc-950 text-white hover:bg-zinc-800"
                  }`}
                >
                  {isRecordingMic ? <Square className="w-3 h-3" /> : <Mic className="w-3.5 h-3.5" />}
                  {isRecordingMic ? `Stop (${micSeconds}s)` : "Record Mic"}
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,video/mp4,.mp3,.mp4,.wav,.m4a,.ogg"
                className="hidden"
                onChange={(e) => {
                  void handleFileSelected(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </div>

            {voiceLibraryItems.length > 0 && (
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1">
                  Or load from Library (Real Reference Audio)
                </label>
                <select
                  value={selectedLibraryClipId}
                  onChange={async (e) => {
                    const id = e.target.value;
                    setSelectedLibraryClipId(id);
                    if (!id) return;
                    const item = voiceLibraryItems.find((i) => i.id === id);
                    if (!item) return;
                    if (
                      item.clonedVoiceId &&
                      clonedVoices.some((cv) => cv.id === item.clonedVoiceId)
                    ) {
                      const match = clonedVoices.find((cv) => cv.id === item.clonedVoiceId)!;
                      selectSavedProfile(match);
                      return;
                    }
                    const url = await getAudioDataUrl(id);
                    if (!url) {
                      setSelectedProfileId("");
                      setRawDataUrl("");
                      setProcessedDataUrl("");
                      setProcessedBase64("");
                      setCaptureError(
                        `Actual reference audio bytes for "${item.title}" are unavailable in IndexedDB. Upload the original MP3/WAV file instead (preset voices are never substituted).`
                      );
                      return;
                    }
                    await loadReferenceDataUrl(url, item.title, item.mimeType || "audio/wav", {
                      libraryItemId: item.id,
                      transcriptHint: item.promptOrTranscript,
                      replaceProfileName: true,
                    });
                  }}
                  className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                >
                  <option value="">Choose uploaded or studio clip...</option>
                  {voiceLibraryItems.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.title} ({formatDuration(i.durationSec)})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {(processedDataUrl || rawDataUrl) && (
              <div className="space-y-3 pt-1">
                <CanvasWaveform
                  audioDataUrl={rawDataUrl}
                  title={sourceFileName || "Reference Clip"}
                  subtitle={
                    refAnalysis
                      ? `${refAnalysis.speechDurationSec.toFixed(1)}s speech / ${refAnalysis.durationSec.toFixed(1)}s total · SNR ${refAnalysis.snrDb} dB · F0 ~${refAnalysis.estimatedPitchHz} Hz`
                      : "Analyzing reference audio..."
                  }
                  accentColor="orange"
                  height={64}
                  bars={140}
                />

                {/* Trim Start / End & Preprocessing Controls */}
                {refAnalysis && (
                  <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3 space-y-2.5">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <div className="flex justify-between text-[11px] text-zinc-600 mb-1 tabular-nums">
                          <span>Trim Start</span>
                          <span className="font-mono">{trimStartSec.toFixed(2)}s</span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={Math.max(0.1, refAnalysis.durationSec - 0.5)}
                          step={0.05}
                          value={trimStartSec}
                          onChange={(e) => setTrimStartSec(Number(e.target.value))}
                          className="w-full studio-slider"
                        />
                      </div>
                      <div>
                        <div className="flex justify-between text-[11px] text-zinc-600 mb-1 tabular-nums">
                          <span>Trim End</span>
                          <span className="font-mono">{trimEndSec.toFixed(2)}s</span>
                        </div>
                        <input
                          type="range"
                          min={Math.min(refAnalysis.durationSec, trimStartSec + 0.5)}
                          max={refAnalysis.durationSec}
                          step={0.05}
                          value={trimEndSec}
                          onChange={(e) => setTrimEndSec(Number(e.target.value))}
                          className="w-full studio-slider"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <label className="inline-flex items-center gap-1.5 text-zinc-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={trimSilence}
                          onChange={(e) => setTrimSilence(e.target.checked)}
                        />
                        Trim Silence
                      </label>
                      <label className="inline-flex items-center gap-1.5 text-zinc-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={noiseReduction}
                          onChange={(e) => setNoiseReduction(e.target.checked)}
                        />
                        Clean Noise Floor
                      </label>
                      <button
                        type="button"
                        disabled={isPreprocessing}
                        onClick={() => void handleReprocessTrim(false)}
                        className="px-2.5 py-1 text-[11px] font-medium bg-white border border-zinc-200 hover:bg-zinc-100 rounded-md cursor-pointer"
                      >
                        {isPreprocessing ? "Processing..." : "Apply Trim & Clean"}
                      </button>
                    </div>
                  </div>
                )}

                {/* Multi-Clip Reference Merging (up to 3 same-speaker clips) */}
                <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-[11px] font-medium text-zinc-800">
                        Multi-Clip Reference Merge (Up to 3 Clips)
                      </div>
                      <div className="text-[10px] text-zinc-500">
                        Combine 2–3 clean clips of the exact same speaker for steadier conditioning.
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={extraRefClips.length >= 2}
                      onClick={() => extraClipInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-white border border-zinc-200 hover:bg-zinc-100 disabled:opacity-40 rounded-md cursor-pointer shrink-0"
                    >
                      <Plus className="w-3 h-3" />
                      Add Clip
                    </button>
                    <input
                      ref={extraClipInputRef}
                      type="file"
                      accept="audio/*,video/mp4,.mp3,.mp4,.wav,.m4a,.ogg"
                      className="hidden"
                      onChange={(e) => {
                        void handleAddExtraClip(e.target.files?.[0]);
                        e.target.value = "";
                      }}
                    />
                  </div>
                  {extraRefClips.length > 0 && (
                    <div className="space-y-1.5">
                      {extraRefClips.map((c, idx) => (
                        <div
                          key={c.id}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-white border border-zinc-200 rounded-md text-[11px]"
                        >
                          <span className="truncate text-zinc-700">
                            Clip #{idx + 2}: {c.fileName}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setExtraRefClips((prev) => prev.filter((item) => item.id !== c.id))
                            }
                            className="text-zinc-400 hover:text-red-600 cursor-pointer shrink-0"
                            aria-label={`Remove ${c.fileName}`}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        disabled={isMergingClips}
                        onClick={() => void handleMergeReferenceClips()}
                        className="w-full px-3 py-1.5 text-[11px] font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-md cursor-pointer"
                      >
                        {isMergingClips
                          ? "Merging Reference Clips..."
                          : `Merge ${1 + extraRefClips.length} Clips into Clean 24 kHz WAV`}
                      </button>
                    </div>
                  )}
                </div>

                {/* Quality Telemetry & Warnings */}
                {refAnalysis && (
                  <div
                    className={`rounded-lg p-3 border text-xs space-y-1.5 ${
                      refAnalysis.qualityStatus === "insufficient"
                        ? "bg-red-50 border-red-200 text-red-900"
                        : refAnalysis.qualityStatus === "warning"
                          ? "bg-amber-50 border-amber-200 text-amber-900"
                          : "bg-emerald-50 border-emerald-200 text-emerald-900"
                    }`}
                  >
                    <div className="flex items-center justify-between font-medium tabular-nums">
                      <span>
                        Quality: {refAnalysis.qualityStatus.toUpperCase()}
                      </span>
                      <span className="font-mono text-[11px]">
                        SNR {refAnalysis.snrDb} dB · Clip {(refAnalysis.clippingRatio * 100).toFixed(2)}%
                      </span>
                    </div>
                    {refAnalysis.qualityWarnings.map((w, i) => (
                      <div key={i} className="text-[11px] flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Reference Transcript */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-zinc-700">
                      Reference Speech Transcript
                    </label>
                    <button
                      type="button"
                      disabled={isTranscribing}
                      onClick={() => void handleTranscribeReference()}
                      className="text-[11px] font-medium text-orange-600 hover:text-orange-700 cursor-pointer"
                    >
                      {isTranscribing ? "Transcribing..." : "Auto Transcribe"}
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    value={referenceTranscript}
                    onChange={(e) => {
                      setReferenceTranscript(e.target.value);
                      setTranscriptSource(e.target.value.trim() ? "user-edited" : "none");
                    }}
                    placeholder="Optional for Browser ONNX cloning (Chatterbox Multilingual & Pocket TTS). Required only for Expert Python IndicF5."
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950"
                  />
                </div>

                {/* Profile Name + Language + Authorization */}
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-[11px] text-zinc-500 block mb-1">
                      Voice Profile Name
                    </label>
                    <input
                      type="text"
                      value={profileName}
                      onChange={(e) => setProfileName(e.target.value)}
                      placeholder="e.g. Founder Studio Voice"
                      className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-zinc-500 block mb-1">
                      Primary Language
                    </label>
                    <select
                      value={languageHint}
                      onChange={(e) =>
                        setLanguageHint(e.target.value as ClonedVoiceProfile["languageHint"])
                      }
                      className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                    >
                      <option value="hinglish">Hinglish (hi + en)</option>
                      <option value="hi">Hindi (Devanagari)</option>
                      <option value="en">English</option>
                      <option value="auto">Auto Detect</option>
                    </select>
                  </div>
                </div>

                <label className="flex items-start gap-2 text-xs text-zinc-700 bg-zinc-50 border border-zinc-200 rounded-lg p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={authorizedConfirmed}
                    onChange={(e) => setAuthorizedConfirmed(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    I confirm I own this recording or hold explicit permission to clone and synthesize this speaker commercially.
                  </span>
                </label>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={
                      isPreprocessing ||
                      (refAnalysis?.speechDurationSec ?? 2) < 1.5 ||
                      !authorizedConfirmed
                    }
                    onClick={() => void handleSaveClonedVoiceProfile(false)}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    Save Cloned Voice
                  </button>
                  <button
                    type="button"
                    disabled={
                      isPreprocessing ||
                      isGeneratingAudition ||
                      (refAnalysis?.speechDurationSec ?? 2) < 1.5 ||
                      !authorizedConfirmed
                    }
                    onClick={() => void handleSaveClonedVoiceProfile(true)}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {isGeneratingAudition ? "Auditioning..." : "Save & Audition"}
                  </button>
                </div>
              </div>
            )}

            {auditionUrl && (
              <WaveformPlayer
                audioDataUrl={auditionUrl}
                title="Reference Clone Audition"
                compact
                accentColor="orange"
              />
            )}

            {captureNotice && (
              <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                {captureNotice}
              </div>
            )}
            {captureError && (
              <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {captureError}
              </div>
            )}
          </div>

          {/* Saved My Cloned Voices Library */}
          <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-zinc-950 tabular-nums">
                My Cloned Voices ({clonedVoices.length})
              </h3>
              <button
                type="button"
                onClick={() => importBundleRef.current?.click()}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                Import JSON
              </button>
              <input
                ref={importBundleRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  void handleImportClonedProfile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </div>

            {clonedVoices.length === 0 ? (
              <div className="text-xs text-zinc-500 bg-zinc-50 border border-zinc-200 rounded-lg p-3">
                No saved cloned voices yet. Upload or record an authorized voice sample above and save it here for reuse across sessions.
              </div>
            ) : (
              <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                {clonedVoices.map((cv) => {
                  const isActive = cv.id === selectedProfileId;
                  return (
                    <div
                      key={cv.id}
                      onClick={() => selectSavedProfile(cv)}
                      className={`p-3 rounded-lg border transition-colors cursor-pointer space-y-2 ${
                        isActive
                          ? "border-orange-500 bg-orange-50/40"
                          : "border-zinc-200 bg-white hover:bg-zinc-50"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          {editingNameId === cv.id ? (
                            <div
                              className="flex items-center gap-1.5"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="text"
                                value={editingNameValue}
                                onChange={(e) => setEditingNameValue(e.target.value)}
                                className="flex-1 text-xs bg-white border border-zinc-300 rounded px-2 py-1"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  if (editingNameValue.trim()) {
                                    onSaveClonedVoice({
                                      ...cv,
                                      name: editingNameValue.trim(),
                                      updatedAt: Date.now(),
                                    });
                                  }
                                  setEditingNameId(null);
                                }}
                                className="px-2 py-1 text-[11px] bg-zinc-950 text-white rounded"
                              >
                                Save
                              </button>
                            </div>
                          ) : (
                            <div className="text-xs font-semibold text-zinc-950 truncate">
                              {cv.name}
                            </div>
                          )}
                          <div className="text-[11px] text-zinc-500 tabular-nums mt-0.5">
                            {cv.speechDurationSec.toFixed(1)}s speech · {cv.snrDb} dB SNR · {cv.languageHint.toUpperCase()} · {cv.preferredModel}
                          </div>
                        </div>
                        <div
                          className="flex items-center gap-1 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            title="Rename"
                            onClick={() => {
                              setEditingNameId(cv.id);
                              setEditingNameValue(cv.name);
                            }}
                            className="px-1.5 py-1 text-[11px] text-zinc-600 hover:text-zinc-950"
                          >
                            Rename
                          </button>
                          <button
                            type="button"
                            title="Duplicate"
                            onClick={() => void handleDuplicateClonedVoice(cv)}
                            className="p-1 text-zinc-500 hover:text-zinc-950"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Export JSON Bundle"
                            onClick={() => void handleExportClonedProfile(cv)}
                            className="p-1 text-zinc-500 hover:text-zinc-950"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Delete"
                            onClick={async () => {
                              await deleteAudioDataUrl(cv.referenceAudioId);
                              onDeleteClonedVoice(cv.id);
                            }}
                            className="p-1 text-zinc-400 hover:text-red-600"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      {isActive && (
                        <div
                          className="space-y-2 pt-1.5 border-t border-zinc-200/70"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="text-[10px] font-mono text-zinc-600 space-y-0.5 bg-white/80 rounded p-2 border border-zinc-200/70">
                            <div>Source: {cv.sourceFileName} · ID: {cv.id}</div>
                            <div>
                              Engine: {cv.modelVersion || getModelVersionLabel(cv.preferredModel)}
                            </div>
                            {cv.speakerConditioning && (
                              <div>
                                Latents: {cv.speakerConditioning.conditioningMethod} · F0 ~{cv.speakerConditioning.estimatedPitchHz}Hz · {cv.speakerConditioning.referenceHash}
                              </div>
                            )}
                          </div>
                          {cv.generationHistory && cv.generationHistory.length > 0 && (
                            <div className="space-y-1">
                              <div className="inline-flex items-center gap-1 text-[10px] font-semibold text-zinc-700">
                                <Clock className="w-3 h-3" />
                                Recent Generations ({cv.generationHistory.length})
                              </div>
                              <div className="space-y-1 max-h-24 overflow-y-auto">
                                {cv.generationHistory.slice(0, 3).map((h) => (
                                  <div
                                    key={h.id}
                                    className="text-[10px] text-zinc-600 bg-white border border-zinc-200/70 rounded px-2 py-1 truncate"
                                  >
                                    {h.durationSec.toFixed(1)}s · {h.masteringPreset} · &ldquo;{h.scriptSnippet}&rdquo;
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={async () => {
                                const url = await getAudioDataUrl(cv.referenceAudioId);
                                if (url) setAuditionUrl(url);
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-white border border-zinc-200 rounded hover:bg-zinc-50 cursor-pointer"
                            >
                              <Play className="w-3 h-3" />
                              Preview Reference
                            </button>
                            <button
                              type="button"
                              disabled={isGeneratingAudition}
                              onClick={() => void handleGenerateAudition(cv)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-orange-600 text-white rounded hover:bg-orange-700 cursor-pointer"
                            >
                              <Sparkles className="w-3 h-3" />
                              Audition Clone
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN: Controls + Script / Screenplay + Pronunciation + Output + Evaluation */}
        <div className="lg:col-span-7 space-y-5">
          <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
            {/* Active Speaker Identity Lock & Fidelity Controls */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-zinc-100">
              <div>
                <div className="text-xs font-medium text-zinc-500">Active Reference Speaker</div>
                <div className="text-base font-semibold text-zinc-950">
                  {selectedProfile ? selectedProfile.name : "No Cloned Voice Selected"}
                </div>
                {selectedProfile && (
                  <div className="text-[11px] text-zinc-500 mt-0.5">
                    Source: {selectedProfile.sourceFileName} · {selectedProfile.languageHint.toUpperCase()}
                    {selectedProfile.speakerConditioning
                      ? ` · ~${selectedProfile.speakerConditioning.estimatedPitchHz} Hz F0`
                      : ""}
                  </div>
                )}
              </div>

              <div className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium rounded-lg border bg-zinc-950 text-white border-zinc-950 shrink-0">
                <Lock className="w-3.5 h-3.5 text-orange-400" />
                Speaker Identity Lock: ENFORCED
              </div>
            </div>

            {!selectedProfile && (processedDataUrl || rawDataUrl) && (
              <div className="border border-orange-300 bg-orange-50 text-orange-950 rounded-lg p-3.5 text-xs space-y-1">
                <div className="font-semibold">
                  Unsaved Reference Clip Loaded: &ldquo;{sourceFileName || profileName}&rdquo;
                </div>
                <div>
                  Confirm permission and click <strong>Save Cloned Voice</strong> in Step 1 to lock this speaker&apos;s identity before generating speech.
                </div>
              </div>
            )}

            {/* Browser Model Picker & Hardware/Offline Readiness Bar */}
            {executionRuntime === "browser-native" && (
              <div className="bg-zinc-50 border border-zinc-200 rounded-xl p-3.5 space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="text-[11px] font-medium text-zinc-600">
                      Browser Inference Engine (Automatic Offline Cache)
                    </div>
                    <div className="text-xs text-zinc-800">
                      Hardware:{" "}
                      <strong>
                        {hwCaps?.webGpuSupported
                          ? `WebGPU (${hwCaps.webGpuAdapterName || "GPU"})`
                          : "CPU SIMD WASM"}
                      </strong>{" "}
                      · Cache:{" "}
                      <span
                        className={
                          activeCacheStatus?.readyOffline
                            ? "text-emerald-700 font-semibold"
                            : "text-zinc-600"
                        }
                      >
                        {activeCacheStatus?.readyOffline
                          ? "Offline Ready"
                          : `Auto-downloads once (${BROWSER_CLONE_MODELS[activeBrowserModelId].totalSizeLabel})`}
                      </span>
                    </div>
                  </div>
                  <select
                    value={activeBrowserModelId}
                    onChange={(e) =>
                      handleSelectBrowserModel(e.target.value as BrowserCloneModelId)
                    }
                    className="text-xs bg-white border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="browser-chatterbox-multilingual">
                      Chatterbox Multilingual (WebGPU · HI/EN/Hinglish · ~1.56 GB · MIT)
                    </option>
                    <option value="browser-pocket-hindi">
                      Pocket TTS Hindi INT4 (CPU/WASM · Devanagari · ~107 MB · CC-BY-4.0)
                    </option>
                    <option value="browser-pocket-english">
                      Pocket TTS English INT8 (CPU/WASM · English · ~140 MB · CC-BY-4.0)
                    </option>
                  </select>
                </div>

                {activeBrowserModelId === "browser-chatterbox-multilingual" &&
                  hwCaps &&
                  !hwCaps.webGpuSupported && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                      <span>
                        WebGPU was not detected on this device; Chatterbox (~1.56 GB) runs very slowly on CPU WASM. Pocket TTS (~107–140 MB) is recommended here.
                      </span>
                      <button
                        type="button"
                        onClick={() => handleSelectBrowserModel("browser-pocket-hindi")}
                        className="px-2 py-1 font-medium bg-amber-700 text-white rounded cursor-pointer shrink-0"
                      >
                        Switch to Pocket TTS Hindi (107 MB)
                      </button>
                    </div>
                  )}

                {activeBrowserModelId === "browser-pocket-hindi" &&
                  scriptDetect.hasLatin &&
                  !scriptDetect.hasDevanagari && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-orange-900 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
                      <span>
                        Pocket TTS Hindi requires Devanagari words for natural Hindi, or Pocket TTS English for pure English scripts.
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={handlePreviewTransliteration}
                          className="px-2 py-1 font-medium bg-white border border-orange-300 rounded cursor-pointer"
                        >
                          Preview Devanagari
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSelectBrowserModel("browser-pocket-english")}
                          className="px-2 py-1 font-medium bg-zinc-950 text-white rounded cursor-pointer"
                        >
                          Use Pocket English
                        </button>
                      </div>
                    </div>
                  )}
              </div>
            )}

            {/* Fidelity vs Custom Delivery + Output Mastering + Sample Rate */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="text-[11px] font-medium text-zinc-600 block mb-1">
                  Fidelity Policy
                </label>
                <select
                  value={selectedProfile?.fidelityMode || fidelityMode}
                  onChange={(e) => {
                    const next = e.target.value as
                      | "maximum-reference-fidelity"
                      | "custom-delivery";
                    setFidelityMode(next);
                    if (selectedProfile) {
                      onSaveClonedVoice({ ...selectedProfile, fidelityMode: next });
                    }
                  }}
                  className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                >
                  <option value="maximum-reference-fidelity">
                    Maximum Reference Fidelity (Default)
                  </option>
                  <option value="custom-delivery">Custom Delivery Override</option>
                </select>
              </div>

              <div>
                <label className="text-[11px] font-medium text-zinc-600 block mb-1">
                  Post-Processing Chain (Preserves Speaker Identity)
                </label>
                <select
                  value={masteringPreset}
                  disabled={isApplyingMastering}
                  onChange={(e) =>
                    void handleSwitchMasteringPreset(e.target.value as VoiceMasteringPreset)
                  }
                  className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                >
                  <option value="raw-reference">Raw Reference Voice (Uncolored)</option>
                  <option value="studio-pure">Studio Pure (Transparent Limiting)</option>
                  <option value="reel-punch">Reel Punch (EQ + Comp)</option>
                  <option value="warm-friendly">Warm Friendly Broadcast</option>
                </select>
              </div>

              <div>
                <label className="text-[11px] font-medium text-zinc-600 block mb-1">
                  Sample Rate & Loudness
                </label>
                <div className="flex items-center gap-1.5">
                  <select
                    value={targetSampleRate}
                    onChange={(e) => setTargetSampleRate(Number(e.target.value) as 24000 | 48000)}
                    className="flex-1 text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2 py-2"
                  >
                    <option value={24000}>24 kHz Native</option>
                    <option value={48000}>48 kHz Upsampled</option>
                  </select>
                  <select
                    value={lufsTarget}
                    onChange={(e) => setLufsTarget(Number(e.target.value) as -16 | -14 | -18)}
                    className="w-24 text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2 py-2"
                  >
                    <option value={-16}>-16 LUFS</option>
                    <option value={-14}>-14 LUFS</option>
                    <option value={-18}>-18 LUFS</option>
                  </select>
                </div>
              </div>
            </div>

            {(selectedProfile?.fidelityMode || fidelityMode) === "custom-delivery" && (
              <div className="grid grid-cols-2 gap-4 bg-zinc-50 border border-zinc-200 rounded-lg p-3">
                <div>
                  <div className="flex justify-between text-[11px] mb-1 tabular-nums">
                    <span className="text-zinc-600">Expressive Exaggeration</span>
                    <span className="font-mono">{exaggeration.toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    min={0.1}
                    max={1.0}
                    step={0.05}
                    value={exaggeration}
                    onChange={(e) => setExaggeration(Number(e.target.value))}
                    className="w-full studio-slider"
                  />
                </div>
                <div>
                  <div className="flex justify-between text-[11px] mb-1 tabular-nums">
                    <span className="text-zinc-600">CFG Pacing Weight</span>
                    <span className="font-mono">{cfgWeight.toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    min={0.1}
                    max={1.0}
                    step={0.05}
                    value={cfgWeight}
                    onChange={(e) => setCfgWeight(Number(e.target.value))}
                    className="w-full studio-slider"
                  />
                </div>
              </div>
            )}

            {/* Layout Mode & Hindi/Hinglish Script Tooling Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5">
                <button
                  type="button"
                  onClick={() => setScriptLayout("single")}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                    scriptLayout === "single" ? "bg-white text-zinc-950 shadow-xs" : "text-zinc-600"
                  }`}
                >
                  Single Script
                </button>
                <button
                  type="button"
                  onClick={() => setScriptLayout("blocks")}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                    scriptLayout === "blocks" ? "bg-white text-zinc-950 shadow-xs" : "text-zinc-600"
                  }`}
                >
                  Multi-Block Screenplay ({blocks.length})
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowDictPanel((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md cursor-pointer"
                >
                  <BookOpen className="w-3.5 h-3.5" />
                  Pronunciation ({dictionary.length})
                </button>
                {scriptLayout === "single" && (
                  <>
                    <button
                      type="button"
                      onClick={handleApplyNormalizationToScript}
                      className="px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md cursor-pointer"
                    >
                      Normalize ₹ / % / Numbers
                    </button>
                    <button
                      type="button"
                      onClick={handlePreviewTransliteration}
                      className="px-2.5 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md cursor-pointer"
                    >
                      Preview Devanagari
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Pronunciation Dictionary Drawer */}
            {showDictPanel && (
              <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3.5 space-y-3">
                <div className="text-xs font-semibold text-zinc-900">
                  Pronunciation Dictionary (Brands, Names & Hinglish Terms)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <input
                    type="text"
                    value={newTerm}
                    onChange={(e) => setNewTerm(e.target.value)}
                    placeholder="Word (e.g. Sonance)"
                    className="text-xs bg-white border border-zinc-200 rounded px-2.5 py-1.5"
                  />
                  <input
                    type="text"
                    value={newSpoken}
                    onChange={(e) => setNewSpoken(e.target.value)}
                    placeholder="Spoken form (So-nance)"
                    className="text-xs bg-white border border-zinc-200 rounded px-2.5 py-1.5"
                  />
                  <select
                    value={newCategory}
                    onChange={(e) =>
                      setNewCategory(e.target.value as "brand" | "character" | "term")
                    }
                    className="text-xs bg-white border border-zinc-200 rounded px-2 py-1.5"
                  >
                    <option value="brand">Brand</option>
                    <option value="character">Character</option>
                    <option value="term">Term</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      if (!newTerm.trim() || !newSpoken.trim()) return;
                      const nextDict: PronunciationEntry[] = [
                        {
                          id: `pron-${Date.now()}`,
                          term: newTerm.trim(),
                          spokenForm: newSpoken.trim(),
                          category: newCategory,
                        },
                        ...dictionary,
                      ];
                      setDictionary(nextDict);
                      if (selectedProfile) {
                        onSaveClonedVoice({
                          ...selectedProfile,
                          pronunciationEntries: nextDict,
                          updatedAt: Date.now(),
                        });
                      }
                      setNewTerm("");
                      setNewSpoken("");
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded cursor-pointer"
                  >
                    Add Override
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {dictionary.map((entry) => (
                    <div
                      key={entry.id}
                      className="inline-flex items-center gap-2 px-2.5 py-1 text-[11px] bg-white border border-zinc-200 rounded"
                    >
                      <span className="font-semibold text-zinc-900">{entry.term}</span>
                      <span className="text-zinc-400">→</span>
                      <span className="text-zinc-700">{entry.spokenForm}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const nextDict = dictionary.filter((x) => x.id !== entry.id);
                          setDictionary(nextDict);
                          if (selectedProfile) {
                            onSaveClonedVoice({
                              ...selectedProfile,
                              pronunciationEntries: nextDict,
                              updatedAt: Date.now(),
                            });
                          }
                        }}
                        className="text-zinc-400 hover:text-red-600 cursor-pointer"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Explicit Transliteration Preview (Never alters script without user click) */}
            {translitPreview && (
              <div className="bg-orange-50 border border-orange-200 rounded-lg p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-orange-950">
                    Devanagari Transliteration Preview ({translitPreview.count} tokens mapped)
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSingleScript(translitPreview.preview);
                        setTranslitPreview(null);
                      }}
                      className="px-2.5 py-1 text-[11px] font-medium bg-orange-600 text-white rounded cursor-pointer"
                    >
                      Apply to Script
                    </button>
                    <button
                      type="button"
                      onClick={() => setTranslitPreview(null)}
                      className="px-2 py-1 text-[11px] text-zinc-700 bg-white border border-zinc-200 rounded cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
                <div className="text-xs text-zinc-800 bg-white border border-orange-100 rounded p-2 whitespace-pre-wrap">
                  {translitPreview.preview}
                </div>
              </div>
            )}

            {scriptLayout === "single" ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-zinc-500">
                  <span>
                    Detected Script: <strong className="text-zinc-900">{scriptDetect.recommendedLangTag.toUpperCase()}</strong>
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSingleScript((s) => `${s.trim()} [pause 350ms] `)}
                      className="px-2 py-0.5 text-[11px] bg-zinc-100 hover:bg-zinc-200 rounded cursor-pointer"
                    >
                      +350ms Pause
                    </button>
                    <button
                      type="button"
                      onClick={() => setSingleScript((s) => `${s.trim()} [pause 750ms] `)}
                      className="px-2 py-0.5 text-[11px] bg-zinc-100 hover:bg-zinc-200 rounded cursor-pointer"
                    >
                      +750ms Pause
                    </button>
                  </div>
                </div>
                <textarea
                  rows={5}
                  value={singleScript}
                  onChange={(e) => setSingleScript(e.target.value)}
                  placeholder="Enter Hindi (देवनागरी), Hinglish, or English narration..."
                  className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-xl p-3.5 focus:outline-none focus:border-zinc-950"
                />
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={noiseReduceOutput}
                      onChange={(e) => setNoiseReduceOutput(e.target.checked)}
                    />
                    Apply Light Output Noise Cleanup
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    {(isGenerating || isGeneratingAudition) && (
                      <button
                        type="button"
                        onClick={handleCancelGeneration}
                        className="inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                      >
                        <Square className="w-3.5 h-3.5" />
                        {longQueueActive ? "Pause Queue" : "Cancel"}
                      </button>
                    )}
                    {singleScript.trim().length > 220 ? (
                      <button
                        type="button"
                        disabled={isGenerating || !selectedProfile}
                        onClick={() => void handleStartNewLongQueue()}
                        className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                      >
                        <Sparkles className="w-4 h-4" />
                        {isGenerating
                          ? "Processing Chunk Queue..."
                          : `Auto-Chunk & Generate (${splitScriptIntoChunks(singleScript, 220).length} chunks)`}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isGenerating || !selectedProfile}
                        onClick={() => void handleGenerateSingle()}
                        className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                      >
                        <Sparkles className="w-4 h-4" />
                        {isGenerating
                          ? "Generating Cloned Voice..."
                          : `Generate Cloned Speech (${
                              executionRuntime === "browser-native"
                                ? BROWSER_CLONE_MODELS[activeBrowserModelId].name
                                : localEngineConfig.preferredModel
                            })`}
                      </button>
                    )}
                  </div>
                </div>

                {/* Long-Script Auto-Chunking Queue Checkpoint Panel */}
                {(longQueue.length > 0 || singleScript.trim().length > 220) && (
                  <div className="bg-zinc-50 border border-zinc-200 rounded-xl p-3.5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-medium text-zinc-900 tabular-nums">
                        Long-Script Auto-Chunk Queue{" "}
                        {longQueue.length > 0
                          ? `(${longQueue.filter((c) => c.status === "done").length}/${longQueue.length} done)`
                          : `(${singleScript.trim().length} chars · ${splitScriptIntoChunks(singleScript, 220).length} chunks ready)`}
                      </div>
                      {longQueue.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {longQueue.some((c) => c.status === "pending" || c.status === "failed") && (
                            <button
                              type="button"
                              disabled={isGenerating || !selectedProfile}
                              onClick={() => void runLongScriptQueue(longQueue)}
                              className="px-2.5 py-1 text-[11px] font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-md cursor-pointer"
                            >
                              Resume Pending
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isGenerating}
                            onClick={() => void handleClearLongQueue()}
                            className="px-2.5 py-1 text-[11px] font-medium text-zinc-700 bg-white border border-zinc-200 hover:bg-zinc-100 rounded-md cursor-pointer"
                          >
                            Clear Queue
                          </button>
                        </div>
                      )}
                    </div>
                    {longQueueError && (
                      <div className="text-[11px] text-red-900 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                        {longQueueError}
                      </div>
                    )}
                    {longQueue.length > 0 && (
                      <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                        {longQueue.map((c) => (
                          <div
                            key={c.id}
                            className="flex items-start justify-between gap-2 bg-white border border-zinc-200 rounded-lg px-2.5 py-2 text-[11px]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 font-medium text-zinc-800 tabular-nums">
                                <span className="font-mono text-zinc-500">#{c.index + 1}</span>
                                <span
                                  className={
                                    c.status === "done"
                                      ? "text-emerald-700"
                                      : c.status === "failed"
                                        ? "text-red-700"
                                        : c.status === "running"
                                          ? "text-orange-700"
                                          : "text-zinc-500"
                                  }
                                >
                                  {c.status.toUpperCase()}
                                </span>
                                {typeof c.durationSec === "number" && (
                                  <span className="text-zinc-400 font-mono">
                                    {c.durationSec.toFixed(1)}s
                                  </span>
                                )}
                              </div>
                              <p className="text-zinc-600 truncate">{c.text}</p>
                              {c.error && (
                                <p className="text-red-600 mt-0.5">{c.error}</p>
                              )}
                            </div>
                            {c.status === "failed" && (
                              <button
                                type="button"
                                disabled={isGenerating || !selectedProfile}
                                onClick={() => void runLongScriptQueue(longQueue, c.id)}
                                className="px-2 py-1 text-[10px] font-medium text-white bg-orange-600 hover:bg-orange-700 rounded cursor-pointer shrink-0"
                              >
                                Retry
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* Advanced Multi-Block Screenplay */
              <div className="space-y-3">
                <div className="space-y-2.5">
                  {blocks.map((blk, idx) => (
                    <div
                      key={blk.id}
                      className="border border-zinc-200 bg-zinc-50/70 rounded-lg p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-zinc-800 tabular-nums">
                          Block {idx + 1}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <select
                            disabled={speakerIdentityLock}
                            value={
                              speakerIdentityLock
                                ? selectedProfileId
                                : blk.clonedVoiceId || selectedProfileId
                            }
                            onChange={(e) =>
                              setBlocks((prev) =>
                                prev.map((b) =>
                                  b.id === blk.id ? { ...b, clonedVoiceId: e.target.value } : b
                                )
                              )
                            }
                            className="text-[11px] bg-white border border-zinc-200 rounded px-2 py-1 disabled:opacity-65"
                          >
                            {clonedVoices.map((cv) => (
                              <option key={cv.id} value={cv.id}>
                                {cv.name}
                              </option>
                            ))}
                          </select>
                          <select
                            value={blk.pauseAfterMs ?? 300}
                            onChange={(e) =>
                              setBlocks((prev) =>
                                prev.map((b) =>
                                  b.id === blk.id
                                    ? { ...b, pauseAfterMs: Number(e.target.value) }
                                    : b
                                )
                              )
                            }
                            className="text-[11px] bg-white border border-zinc-200 rounded px-2 py-1 tabular-nums"
                          >
                            <option value={0}>0ms Pause</option>
                            <option value={250}>250ms Pause</option>
                            <option value={400}>400ms Pause</option>
                            <option value={750}>750ms Pause</option>
                            <option value={1200}>1.2s Pause</option>
                          </select>
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => {
                              if (idx === 0) return;
                              setBlocks((prev) => {
                                const copy = [...prev];
                                [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
                                return copy;
                              });
                            }}
                            className="p-1 text-zinc-500 hover:text-zinc-950 disabled:opacity-30 cursor-pointer"
                            title="Move Up"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === blocks.length - 1}
                            onClick={() => {
                              if (idx === blocks.length - 1) return;
                              setBlocks((prev) => {
                                const copy = [...prev];
                                [copy[idx + 1], copy[idx]] = [copy[idx], copy[idx + 1]];
                                return copy;
                              });
                            }}
                            className="p-1 text-zinc-500 hover:text-zinc-950 disabled:opacity-30 cursor-pointer"
                            title="Move Down"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={activeBlockGeneratingId === blk.id}
                            onClick={() => void handleGenerateSingleBlock(blk.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-white border border-zinc-200 hover:bg-zinc-100 rounded cursor-pointer"
                          >
                            <RefreshCw className="w-3 h-3" />
                            {activeBlockGeneratingId === blk.id ? "Generating..." : "Render Block"}
                          </button>
                          {blocks.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                setBlocks((prev) => prev.filter((b) => b.id !== blk.id))
                              }
                              className="p-1 text-zinc-400 hover:text-red-600 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                      <textarea
                        rows={2}
                        value={blk.text}
                        onChange={(e) =>
                          setBlocks((prev) =>
                            prev.map((b) =>
                              b.id === blk.id ? { ...b, text: e.target.value } : b
                            )
                          )
                        }
                        placeholder="Enter block lines..."
                        className="w-full text-xs bg-white border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950"
                      />
                      {blk.lastAudioDataUrl && (
                        <WaveformPlayer
                          audioDataUrl={blk.lastAudioDataUrl}
                          title={`Block ${idx + 1} Take`}
                          compact
                          downloadName={`sonance-block-${idx + 1}`}
                        />
                      )}
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      setBlocks((prev) => [
                        ...prev,
                        {
                          id: `tc-blk-${Date.now()}`,
                          text: "",
                          style: "",
                          pauseAfterMs: 350,
                        },
                      ])
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Screenplay Block
                  </button>

                  <div className="flex flex-wrap items-center gap-2">
                    {isGenerating && (
                      <button
                        type="button"
                        onClick={handleCancelGeneration}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                      >
                        <Square className="w-3.5 h-3.5" />
                        Pause / Cancel
                      </button>
                    )}
                    {!isGenerating && renderedBlockCount > 0 && pendingBlockCount > 0 && (
                      <button
                        type="button"
                        disabled={!selectedProfile}
                        onClick={() => void handleGenerateAllAndMerge(true)}
                        className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium text-zinc-950 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Resume Pending ({pendingBlockCount} left)
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isGenerating || !selectedProfile}
                      onClick={() => void handleGenerateAllAndMerge(false)}
                      className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg cursor-pointer"
                    >
                      <Sparkles className="w-4 h-4" />
                      {isGenerating ? "Rendering Blocks & Merging..." : "Generate All & Merge Master"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {browserProgress && (
              <div className="border border-orange-200 bg-orange-50/70 rounded-lg p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-orange-950">{browserProgress.detail}</span>
                  <span className="font-mono text-orange-800 tabular-nums">
                    {browserProgress.percent}%
                  </span>
                </div>
                <div className="w-full h-1.5 bg-orange-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-orange-600 transition-all"
                    style={{ width: `${browserProgress.percent}%` }}
                  />
                </div>
              </div>
            )}

            {genError && (
              <div className="border border-red-200 bg-red-50 text-red-900 rounded-lg p-3.5 text-xs space-y-1">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4" />
                  Synthesis Notice {genError.engine ? `(${genError.engine})` : ""}
                </div>
                <div>{genError.message}</div>
                {genError.requestId && (
                  <div className="font-mono text-[11px] text-red-700">
                    Request ID: {genError.requestId}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Generated Audio, Side-by-Side Comparison & Verification */}
          {outputAudioUrl && outputMeta && (
            <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 text-emerald-700 font-medium">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    Locked Speaker: <strong>{outputMeta.speakerName}</strong> · Engine:{" "}
                    <strong>{outputMeta.engineLabel}</strong>
                  </span>
                </div>
                <span className="font-mono text-zinc-500 tabular-nums">
                  {outputMeta.nativeSampleRate / 1000}k Native → {outputMeta.outputSampleRate / 1000}k
                  {outputMeta.isUpsampled ? " Upsampled" : " Native"} · {outputMeta.requestId}
                </span>
              </div>

              {rawOutputAudioUrl && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg">
                  <span className="text-[11px] font-medium text-zinc-700">
                    {isApplyingMastering
                      ? "Switching mastering preset (identity locked)..."
                      : "Switch Mastering Without Regenerating:"}
                  </span>
                  <div className="inline-flex flex-wrap items-center gap-1">
                    {(
                      [
                        { id: "raw-reference", label: "Raw Reference" },
                        { id: "studio-pure", label: "Studio Pure" },
                        { id: "reel-punch", label: "Reel Punch" },
                        { id: "warm-friendly", label: "Warm Friendly" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isApplyingMastering}
                        onClick={() => void handleSwitchMasteringPreset(opt.id)}
                        className={`px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer disabled:opacity-50 ${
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
              )}

              <div className="space-y-2">
                <div className="text-[11px] font-medium text-zinc-500">
                  3-Way A/B Audition (mutually exclusive playback)
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {activeReferencePreviewUrl && (
                    <WaveformPlayer
                      audioDataUrl={activeReferencePreviewUrl}
                      title="A · Original Reference"
                      meta={selectedProfile?.sourceFileName || outputMeta.speakerName}
                      compact
                      accentColor="dark"
                      externalPlayCommand={getAbPauseCommand("ref")}
                      onPlayStateChange={(p) => handleAbPlayStateChange("ref", p)}
                    />
                  )}
                  {rawOutputAudioUrl && (
                    <WaveformPlayer
                      audioDataUrl={rawOutputAudioUrl}
                      title="B · Raw Clone (Unmastered)"
                      meta={`${outputMeta.nativeSampleRate / 1000} kHz native model output`}
                      compact
                      accentColor="dark"
                      externalPlayCommand={getAbPauseCommand("raw")}
                      onPlayStateChange={(p) => handleAbPlayStateChange("raw", p)}
                    />
                  )}
                  <WaveformPlayer
                    audioDataUrl={outputAudioUrl}
                    title="C · Mastered Output"
                    meta={`${outputMeta.outputSampleRate / 1000} kHz (${masteringPreset}) · ${formatDuration(outputMeta.durationSec)}`}
                    downloadName="sonance-true-clone"
                    compact
                    accentColor="orange"
                    externalPlayCommand={getAbPauseCommand("master")}
                    onPlayStateChange={(p) => handleAbPlayStateChange("master", p)}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-100">
                <button
                  type="button"
                  disabled={isComparingAcoustics}
                  onClick={() => void handleEvaluateAcoustics()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-zinc-900 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                >
                  <FileAudio className="w-3.5 h-3.5" />
                  {isComparingAcoustics
                    ? "Running WeSpeaker & Acoustic Verification..."
                    : "Re-Verify Reference vs Output Similarity"}
                </button>

                {outputItem && (
                  <button
                    type="button"
                    onClick={() => onSendToMixerVoice(outputItem.id)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg cursor-pointer"
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    Send Voice to Studio Mixer
                  </button>
                )}
              </div>

              {/* Honest Calibrated Speaker Verification Matrix */}
              {!acousticReport ? (
                <div className="text-xs text-zinc-500 bg-zinc-50 border border-zinc-200 rounded-lg p-3">
                  {isComparingAcoustics
                    ? "Computing WeSpeaker ResNet34-LM speaker embedding cosine and acoustic F0/timbre verification..."
                    : "Acoustic Similarity: Not Evaluated — click Re-Verify above to run WeSpeaker embedding and spectral verification."}
                </div>
              ) : (
                <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-4 space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 tabular-nums">
                    <div>
                      <div className="text-[11px] text-zinc-500">WeSpeaker Cosine</div>
                      <div className="text-base font-semibold text-orange-700 font-mono">
                        {typeof acousticReport.speakerRawCosine === "number"
                          ? acousticReport.speakerRawCosine.toFixed(3)
                          : typeof acousticReport.speakerEmbeddingSimilarityPct === "number"
                            ? (acousticReport.speakerEmbeddingSimilarityPct / 100).toFixed(3)
                            : "N/A"}
                      </div>
                      <div className="text-[10px] text-zinc-600 truncate">
                        {acousticReport.speakerBandLabel || "ResNet34-LM Vector"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-500">Timbre Spectral</div>
                      <div className="text-base font-semibold text-zinc-950">
                        {acousticReport.timbreSpectralScore}/100
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-500">Pitch Match</div>
                      <div className="text-base font-semibold text-zinc-950">
                        {acousticReport.pitchMatchScore}/100
                      </div>
                      <div className="text-[10px] font-mono text-zinc-500">
                        Ref {acousticReport.f0RefHz}Hz / Gen {acousticReport.f0GenHz}Hz
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-500">Rhythm &amp; Cadence</div>
                      <div className="text-base font-semibold text-zinc-950">
                        {acousticReport.rhythmCadenceScore}/100
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-500">Audio Quality</div>
                      <div className="text-base font-semibold text-zinc-950">
                        {acousticReport.audioQualityScore}/100
                      </div>
                      <div className="text-[10px] font-mono text-zinc-500">
                        SNR {acousticReport.snrGenDb}dB
                      </div>
                    </div>
                  </div>
                  {(acousticReport.sameSpeakerTypicalRange ||
                    acousticReport.differentSpeakerTypicalRange) && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] tabular-nums">
                      <div className="bg-white border border-zinc-200 rounded-md px-2.5 py-1.5 text-zinc-700">
                        <strong>Same-Speaker Typical Range:</strong>{" "}
                        <span className="font-mono">
                          {acousticReport.sameSpeakerTypicalRange || "0.60–0.86"}
                        </span>
                      </div>
                      <div className="bg-white border border-zinc-200 rounded-md px-2.5 py-1.5 text-zinc-700">
                        <strong>Different-Speaker Typical Range:</strong>{" "}
                        <span className="font-mono">
                          {acousticReport.differentSpeakerTypicalRange || "< 0.42"}
                        </span>
                      </div>
                    </div>
                  )}
                  {acousticReport.honestCalibrationNote && (
                    <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5 leading-relaxed">
                      <strong>Honest Calibration:</strong>{" "}
                      {acousticReport.honestCalibrationNote}
                    </div>
                  )}
                  {scriptCadenceCheck && (
                    <div
                      className={`text-[11px] px-2.5 py-1.5 rounded border ${
                        scriptCadenceCheck.status === "normal"
                          ? "bg-white border-zinc-200 text-zinc-700"
                          : "bg-amber-50 border-amber-200 text-amber-900"
                      }`}
                    >
                      <strong>Duration &amp; Cadence Check:</strong> {scriptCadenceCheck.note}
                    </div>
                  )}
                  <p className="text-[11px] text-zinc-600 leading-relaxed">
                    <strong>Measured Verification:</strong> {acousticReport.methodSummary}
                  </p>
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    {acousticReport.disclaimer}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
