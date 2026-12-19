import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Lock,
  Mic,
  Music,
  Plus,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import type {
  ClonedVoiceProfile,
  GenerationDiagnostics,
  LibraryItem,
  LocalEngineConfig,
  VoiceMasteringPreset,
} from "../types/studio";
import { concatenateAudioSegmentsWav, masterVoiceWav } from "../utils/audioMixer";
import {
  DEFAULT_LOCAL_ENGINE_CONFIG,
  formatDuration,
  getAudioDataUrl,
} from "../utils/audioStorage";
import { suggestBgMusicPromptOffline } from "../utils/audioSynth";
import {
  probeBrowserHardwareClient,
  synthesizeBrowserCloneClient,
} from "../utils/browserCloneClient";
import {
  BROWSER_CLONE_MODELS,
  isBrowserNativeModelId,
  type BrowserCloneModelId,
  type BrowserHardwareCapabilities,
} from "../utils/browserCloneModels";
import type { BrowserProgressEvent } from "../utils/browserCloneEngine";
import { EngineSetupDiagnostics } from "./EngineSetupDiagnostics";
import { TrueClonePanel } from "./TrueClonePanel";
import { WaveformPlayer } from "./WaveformPlayer";

export type SeedTrueClonePayload =
  | {
      nonce: number;
      action: "load-cloned-profile";
      clonedVoiceId: string;
    }
  | {
      nonce: number;
      action: "load-library-audio";
      libraryItemId?: string;
      dataUrl?: string;
      fileName: string;
      mimeType: string;
      transcriptHint?: string;
      missingAudioError?: string;
    };

export type VoiceStudioTab = "true-clone" | "dialogue" | "engine-setup";

interface VoiceStudioViewProps {
  library: LibraryItem[];
  clonedVoices: ClonedVoiceProfile[];
  localEngineConfig: LocalEngineConfig;
  diagnosticsHistory: GenerationDiagnostics[];
  seedTrueClone?: SeedTrueClonePayload | null;
  seedVoiceDirection?: {
    style?: string;
    script?: string;
    pairedMusicTitle?: string;
    mode?: VoiceStudioTab;
    title?: string;
    libraryItemId?: string;
    transcriptHint?: string;
  } | null;
  onClearSeedTrueClone?: () => void;
  onClearSeedDirection?: () => void;
  onSaveClonedVoice: (profile: ClonedVoiceProfile) => void;
  onDeleteClonedVoice: (id: string) => void;
  onUpdateLocalEngineConfig: (next: LocalEngineConfig) => void;
  onRecordDiagnostic: (entry: GenerationDiagnostics) => void;
  onClearDiagnostics: () => void;
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onSendToMusic: (prompt: string, bpm?: number) => void;
  onSendToMixerVoice: (itemId: string) => void;
}

interface ClonedDialogueLine {
  id: string;
  speakerSlot: "speaker1" | "speaker2";
  text: string;
  pauseAfterMs: number;
  lastAudioDataUrl?: string;
  lastDurationSec?: number;
}

const STUDIO_TABS: Array<{ id: VoiceStudioTab; label: string; icon: typeof Mic }> = [
  { id: "true-clone", label: "True Voice Clone (Browser AI)", icon: Lock },
  { id: "dialogue", label: "Cloned Dialogue (Multi-Speaker)", icon: Users },
  { id: "engine-setup", label: "Engine Setup & Diagnostics", icon: Wrench },
];

export function VoiceStudioView({
  library,
  clonedVoices,
  localEngineConfig,
  diagnosticsHistory,
  seedTrueClone,
  seedVoiceDirection,
  onClearSeedTrueClone,
  onClearSeedDirection,
  onSaveClonedVoice,
  onDeleteClonedVoice,
  onUpdateLocalEngineConfig,
  onRecordDiagnostic,
  onClearDiagnostics,
  onAddLibraryItem,
  onSendToMusic,
  onSendToMixerVoice,
}: VoiceStudioViewProps) {
  const effectiveConfig = localEngineConfig || DEFAULT_LOCAL_ENGINE_CONFIG;
  const [activeTab, setActiveTab] = useState<VoiceStudioTab>("true-clone");
  const [pairedMusicNotice, setPairedMusicNotice] = useState<string>("");

  // Multi-Speaker Cloned Dialogue state
  const [speaker1Id, setSpeaker1Id] = useState<string>(clonedVoices[0]?.id || "");
  const [speaker2Id, setSpeaker2Id] = useState<string>(
    clonedVoices[1]?.id || clonedVoices[0]?.id || ""
  );
  const [dialogueMastering, setDialogueMastering] =
    useState<VoiceMasteringPreset>("studio-pure");
  const [dialogueModelId, setDialogueModelId] = useState<BrowserCloneModelId>(
    isBrowserNativeModelId(effectiveConfig.preferredModel)
      ? effectiveConfig.preferredModel
      : "browser-chatterbox-multilingual"
  );
  const [dialogueLines, setDialogueLines] = useState<ClonedDialogueLine[]>([
    {
      id: "dlg-1",
      speakerSlot: "speaker1",
      text: "Namaste dosto! Aaj hum apne hi cloned voices se ek natural conversation bana rahe hain.",
      pauseAfterMs: 320,
    },
    {
      id: "dlg-2",
      speakerSlot: "speaker2",
      text: "Aur best part? Sab kuch seedha browser mein chalta hai — zero API keys, zero preset substitution.",
      pauseAfterMs: 280,
    },
  ]);
  const [hwCaps, setHwCaps] = useState<BrowserHardwareCapabilities | null>(null);
  const [isSynthesizingDialogue, setIsSynthesizingDialogue] = useState(false);
  const [activeLineId, setActiveLineId] = useState<string | null>(null);
  const [dialogueProgress, setDialogueProgress] = useState<BrowserProgressEvent | null>(null);
  const [dialogueError, setDialogueError] = useState("");
  const [dialogueOutputUrl, setDialogueOutputUrl] = useState("");
  const [dialogueOutputItem, setDialogueOutputItem] = useState<LibraryItem | null>(null);
  const [dialogueOutputMeta, setDialogueOutputMeta] = useState<{
    durationSec: number;
    sampleRate: number;
    turnsCount: number;
  } | null>(null);
  const dialogueAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void probeBrowserHardwareClient()
      .then((caps) => setHwCaps(caps))
      .catch(() => null);
  }, []);

  useEffect(() => {
    if (clonedVoices.length === 0) {
      setSpeaker1Id("");
      setSpeaker2Id("");
      return;
    }
    if (!clonedVoices.some((v) => v.id === speaker1Id)) {
      setSpeaker1Id(clonedVoices[0].id);
    }
    if (!clonedVoices.some((v) => v.id === speaker2Id)) {
      setSpeaker2Id((clonedVoices[1] || clonedVoices[0]).id);
    }
  }, [clonedVoices, speaker1Id, speaker2Id]);

  useEffect(() => {
    if (seedTrueClone) {
      setActiveTab("true-clone");
    }
  }, [seedTrueClone]);

  useEffect(() => {
    if (!seedVoiceDirection) return;
    if (seedVoiceDirection.mode) {
      setActiveTab(seedVoiceDirection.mode);
    }
    if (seedVoiceDirection.pairedMusicTitle) {
      setPairedMusicNotice(
        `Background music "${seedVoiceDirection.pairedMusicTitle}" is queued in Studio Mixer Track 02.`
      );
    }
    onClearSeedDirection?.();
  }, [seedVoiceDirection, onClearSeedDirection]);

  const speaker1 = clonedVoices.find((v) => v.id === speaker1Id) || null;
  const speaker2 = clonedVoices.find((v) => v.id === speaker2Id) || null;

  const updateLine = (id: string, patch: Partial<ClonedDialogueLine>) => {
    setDialogueLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  };

  const moveLine = (idx: number, delta: -1 | 1) => {
    setDialogueLines((prev) => {
      const next = [...prev];
      const target = idx + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const addLine = () => {
    const lastSlot = dialogueLines[dialogueLines.length - 1]?.speakerSlot || "speaker2";
    setDialogueLines((prev) => [
      ...prev,
      {
        id: `dlg-${Date.now().toString(36)}`,
        speakerSlot: lastSlot === "speaker1" ? "speaker2" : "speaker1",
        text: "",
        pauseAfterMs: 300,
      },
    ]);
  };

  const removeLine = (id: string) => {
    setDialogueLines((prev) => (prev.length > 1 ? prev.filter((l) => l.id !== id) : prev));
  };

  const handleCancelDialogue = () => {
    dialogueAbortRef.current?.abort();
  };

  const handleGenerateDialogue = async (singleLineId?: string) => {
    setDialogueError("");
    const targets = singleLineId
      ? dialogueLines.filter((l) => l.id === singleLineId)
      : dialogueLines.filter((l) => l.text.trim().length > 0);

    if (targets.length === 0) {
      setDialogueError("Enter dialogue text in at least one turn first.");
      return;
    }

    for (const line of targets) {
      const assigned = line.speakerSlot === "speaker1" ? speaker1 : speaker2;
      if (!assigned) {
        setDialogueError(
          "Assign a genuine saved Cloned Voice to both speakers before generating."
        );
        return;
      }
    }

    const abortCtrl = new AbortController();
    dialogueAbortRef.current = abortCtrl;
    setIsSynthesizingDialogue(true);
    const started = performance.now();

    try {
      const updatedMap = new Map<string, { url: string; durationSec: number }>();

      for (const line of targets) {
        if (abortCtrl.signal.aborted) {
          throw new DOMException("Dialogue synthesis cancelled.", "AbortError");
        }
        const profile = (line.speakerSlot === "speaker1" ? speaker1 : speaker2)!;
        const refUrl = await getAudioDataUrl(profile.referenceAudioId);
        if (!refUrl) {
          throw new Error(
            `Reference audio bytes for "${profile.name}" are missing from browser storage. Re-upload it in True Voice Clone (no preset voice substitution).`
          );
        }

        setActiveLineId(line.id);
        const lang =
          profile.languageHint === "hi"
            ? "hi"
            : profile.languageHint === "en"
              ? "en"
              : "hinglish";

        const out = await synthesizeBrowserCloneClient({
          modelId: dialogueModelId,
          text: line.text.trim(),
          language: lang,
          referenceWavDataUrl: refUrl,
          exaggeration:
            profile.fidelityMode === "maximum-reference-fidelity"
              ? 0.45
              : effectiveConfig.exaggeration ?? 0.5,
          preferWebGpu: hwCaps?.webGpuSupported ?? true,
          onProgress: (ev) => setDialogueProgress(ev),
          signal: abortCtrl.signal,
        });

        updatedMap.set(line.id, { url: out.wavDataUrl, durationSec: out.durationSec });
      }

      const nextLines = dialogueLines.map((l) => {
        const synthesized = updatedMap.get(l.id);
        return synthesized
          ? {
              ...l,
              lastAudioDataUrl: synthesized.url,
              lastDurationSec: synthesized.durationSec,
            }
          : l;
      });
      setDialogueLines(nextLines);

      if (!singleLineId) {
        const nonEmpty = nextLines.filter((l) => l.text.trim() && l.lastAudioDataUrl);
        if (nonEmpty.length === 0) {
          throw new Error("No synthesized dialogue turns were produced.");
        }
        const merged = await concatenateAudioSegmentsWav(
          nonEmpty.map((l) => ({
            audioDataUrl: l.lastAudioDataUrl!,
            pauseAfterMs: l.pauseAfterMs,
          })),
          effectiveConfig.targetSampleRate || 24000
        );
        const mastered = await masterVoiceWav(merged.dataUrl, dialogueMastering, {
          targetSampleRate: effectiveConfig.targetSampleRate || 24000,
          lufsTarget: effectiveConfig.lufsTarget || -16,
          noiseReduce: Boolean(effectiveConfig.noiseReduceOutput),
        });

        const transcriptText = nonEmpty
          .map((l) => {
            const name =
              (l.speakerSlot === "speaker1" ? speaker1?.name : speaker2?.name) ||
              l.speakerSlot;
            return `${name}: ${l.text.trim()}`;
          })
          .join("\n");

        const itemId = `dlg-clone-${Date.now()}`;
        const title = `${speaker1?.name || "Speaker 1"} & ${speaker2?.name || "Speaker 2"} — Dialogue`;
        const newItem: LibraryItem = {
          id: itemId,
          kind: "voice",
          trackRole: "voice",
          title,
          subtitle: `Browser AI Dialogue (${nonEmpty.length} turns) · ${mastered.outputSampleRate / 1000} kHz · ${formatDuration(mastered.durationSec)}`,
          promptOrTranscript: transcriptText,
          tags: ["voice", "dialogue", "true-clone", dialogueModelId, dialogueMastering],
          createdAt: Date.now(),
          durationSec: mastered.durationSec,
          mimeType: "audio/wav",
          hasAudio: true,
          clonedVoiceId: speaker1?.id,
          engineUsed: dialogueModelId,
          nativeSampleRate: 24000,
          outputSampleRate: mastered.outputSampleRate,
        };

        await onAddLibraryItem(newItem, mastered.dataUrl);
        setDialogueOutputUrl(mastered.dataUrl);
        setDialogueOutputItem(newItem);
        setDialogueOutputMeta({
          durationSec: mastered.durationSec,
          sampleRate: mastered.outputSampleRate,
          turnsCount: nonEmpty.length,
        });

        onRecordDiagnostic({
          requestId: itemId,
          timestamp: Date.now(),
          engineId: dialogueModelId,
          engineLabel: `${BROWSER_CLONE_MODELS[dialogueModelId].name} (Dialogue)`,
          engineCategory: "local-true-clone",
          provider: "Browser ONNX / WebGPU",
          modelVersion: BROWSER_CLONE_MODELS[dialogueModelId].upstreamRepo,
          localVsCloud: "browser",
          supportsReferenceCloning: true,
          languagesSupported: "Hindi / Hinglish / English",
          knownRequestLimits: "Unlimited on-device synthesis",
          status: "success",
          durationMs: Math.round(performance.now() - started),
          nativeSampleRate: 24000,
          outputSampleRate: mastered.outputSampleRate,
          isUpsampled: mastered.outputSampleRate > 24000,
        });
      }
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      setDialogueError(
        isAbort
          ? "Dialogue synthesis paused. Completed turns are kept."
          : err instanceof Error
            ? `${err.message} (Speaker Identity Lock prevented preset substitution.)`
            : "Cloned dialogue generation failed."
      );
    } finally {
      dialogueAbortRef.current = null;
      setActiveLineId(null);
      setDialogueProgress(null);
      setIsSynthesizingDialogue(false);
    }
  };

  const handleSuggestBgMusic = () => {
    const combinedText = dialogueLines
      .map((l) => l.text.trim())
      .filter(Boolean)
      .join(" ");
    const suggestion = suggestBgMusicPromptOffline(
      combinedText,
      "warm conversational podcast underscore"
    );
    onSendToMusic(suggestion.prompt, suggestion.bpm);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-zinc-200 pb-5">
        <div>
          <h1 className="font-display text-2xl md:text-3xl font-bold tracking-tight text-zinc-950">
            Voice Studio
          </h1>
          <p className="text-sm text-zinc-500 mt-1">
            Zero-API-key, browser-native voice cloning with permanent Speaker Identity Lock.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 bg-zinc-100 p-1 rounded-xl">
          {STUDIO_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? "bg-white text-zinc-950 shadow-xs"
                    : "text-zinc-600 hover:text-zinc-950"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {pairedMusicNotice && (
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-orange-50 border border-orange-200 rounded-xl text-xs text-orange-900">
          <span className="inline-flex items-center gap-2">
            <Music className="w-3.5 h-3.5 shrink-0" />
            {pairedMusicNotice}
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

      {activeTab === "true-clone" && (
        <TrueClonePanel
          library={library}
          clonedVoices={clonedVoices}
          localEngineConfig={effectiveConfig}
          seedTrueClone={seedTrueClone}
          onClearSeedTrueClone={onClearSeedTrueClone}
          onUpdateLocalEngineConfig={onUpdateLocalEngineConfig}
          onSaveClonedVoice={onSaveClonedVoice}
          onDeleteClonedVoice={onDeleteClonedVoice}
          onAddLibraryItem={onAddLibraryItem}
          onSendToMixerVoice={onSendToMixerVoice}
          onRecordDiagnostic={onRecordDiagnostic}
          onOpenEngineSetup={() => setActiveTab("engine-setup")}
        />
      )}

      {activeTab === "dialogue" && (
        <div className="space-y-5">
          {clonedVoices.length === 0 ? (
            <div className="border border-zinc-200 bg-white rounded-xl p-8 text-center space-y-3">
              <div className="w-10 h-10 rounded-full bg-zinc-100 mx-auto flex items-center justify-center">
                <Lock className="w-5 h-5 text-zinc-700" />
              </div>
              <h2 className="text-base font-semibold text-zinc-950">
                Save a Cloned Voice First
              </h2>
              <p className="text-xs text-zinc-500 max-w-md mx-auto">
                Cloned Dialogue exclusively uses your genuine reference-conditioned voices
                (no preset/catalog voices). Record or upload a clean reference clip in True
                Voice Clone to unlock multi-speaker scripts.
              </p>
              <button
                type="button"
                onClick={() => setActiveTab("true-clone")}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg cursor-pointer"
              >
                <Mic className="w-3.5 h-3.5" />
                Open True Voice Clone
              </button>
            </div>
          ) : (
            <>
              <div className="border border-zinc-200 bg-white rounded-xl p-5 grid grid-cols-1 md:grid-cols-4 gap-4">
                <div>
                  <label className="text-[11px] font-medium text-zinc-500 block mb-1">
                    Speaker 1 (Cloned Voice)
                  </label>
                  <select
                    value={speaker1Id}
                    onChange={(e) => setSpeaker1Id(e.target.value)}
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                  >
                    {clonedVoices.map((cv) => (
                      <option key={cv.id} value={cv.id}>
                        {cv.name} ({cv.languageHint.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-medium text-zinc-500 block mb-1">
                    Speaker 2 (Cloned Voice)
                  </label>
                  <select
                    value={speaker2Id}
                    onChange={(e) => setSpeaker2Id(e.target.value)}
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                  >
                    {clonedVoices.map((cv) => (
                      <option key={cv.id} value={cv.id}>
                        {cv.name} ({cv.languageHint.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-medium text-zinc-500 block mb-1">
                    Browser Cloning Model
                  </label>
                  <select
                    value={dialogueModelId}
                    onChange={(e) =>
                      setDialogueModelId(e.target.value as BrowserCloneModelId)
                    }
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                  >
                    {(Object.keys(BROWSER_CLONE_MODELS) as BrowserCloneModelId[]).map(
                      (id) => (
                        <option key={id} value={id}>
                          {BROWSER_CLONE_MODELS[id].name}
                        </option>
                      )
                    )}
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-medium text-zinc-500 block mb-1">
                    Final Mastering
                  </label>
                  <select
                    value={dialogueMastering}
                    onChange={(e) =>
                      setDialogueMastering(e.target.value as VoiceMasteringPreset)
                    }
                    className="w-full text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-2 focus:outline-none focus:border-zinc-950"
                  >
                    <option value="raw-reference">Raw Reference (Uncolored)</option>
                    <option value="studio-pure">Studio Pure (Balanced)</option>
                    <option value="warm-friendly">Warm Friendly</option>
                    <option value="reel-punch">Reel Punch</option>
                  </select>
                </div>
              </div>

              <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-zinc-950">
                      Multi-Speaker Screenplay
                    </h2>
                    <p className="text-xs text-zinc-500">
                      Each turn is synthesized strictly from the assigned speaker&apos;s
                      reference recording.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={addLine}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-zinc-900 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Add Turn
                    </button>
                    <button
                      type="button"
                      onClick={handleSuggestBgMusic}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-900 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                    >
                      <Music className="w-3.5 h-3.5" />
                      Suggest &amp; Open BG Music
                    </button>
                  </div>
                </div>

                <div className="space-y-3">
                  {dialogueLines.map((line, idx) => {
                    const isWorking = activeLineId === line.id;
                    return (
                      <div
                        key={line.id}
                        className="border border-zinc-200 bg-zinc-50/70 rounded-xl p-3.5 space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] font-mono text-zinc-500">
                              #{idx + 1}
                            </span>
                            <select
                              value={line.speakerSlot}
                              onChange={(e) =>
                                updateLine(line.id, {
                                  speakerSlot: e.target.value as "speaker1" | "speaker2",
                                })
                              }
                              className="text-xs font-medium bg-white border border-zinc-200 rounded-lg px-2 py-1 focus:outline-none focus:border-zinc-950"
                            >
                              <option value="speaker1">
                                Speaker 1: {speaker1?.name || "Unassigned"}
                              </option>
                              <option value="speaker2">
                                Speaker 2: {speaker2?.name || "Unassigned"}
                              </option>
                            </select>
                            <label className="text-[11px] text-zinc-500 inline-flex items-center gap-1 tabular-nums">
                              Pause
                              <input
                                type="number"
                                min={0}
                                max={3000}
                                step={50}
                                value={line.pauseAfterMs}
                                onChange={(e) =>
                                  updateLine(line.id, {
                                    pauseAfterMs: Math.max(
                                      0,
                                      Math.min(3000, Number(e.target.value) || 0)
                                    ),
                                  })
                                }
                                className="w-16 text-xs bg-white border border-zinc-200 rounded px-1.5 py-0.5 font-mono"
                              />
                              ms
                            </label>
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={isSynthesizingDialogue || !line.text.trim()}
                              onClick={() => void handleGenerateDialogue(line.id)}
                              className="px-2 py-1 text-[11px] font-medium bg-white border border-zinc-200 hover:bg-zinc-100 disabled:opacity-50 rounded-md cursor-pointer"
                            >
                              {isWorking ? "Generating..." : "Preview Turn"}
                            </button>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveLine(idx, -1)}
                              className="p-1 text-zinc-500 hover:text-zinc-950 disabled:opacity-30 cursor-pointer"
                              aria-label="Move turn up"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === dialogueLines.length - 1}
                              onClick={() => moveLine(idx, 1)}
                              className="p-1 text-zinc-500 hover:text-zinc-950 disabled:opacity-30 cursor-pointer"
                              aria-label="Move turn down"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={dialogueLines.length <= 1}
                              onClick={() => removeLine(line.id)}
                              className="p-1 text-zinc-500 hover:text-red-600 disabled:opacity-30 cursor-pointer"
                              aria-label="Delete turn"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        <textarea
                          rows={2}
                          value={line.text}
                          onChange={(e) => updateLine(line.id, { text: e.target.value })}
                          placeholder="Enter Hindi, Hinglish, or English line..."
                          className="w-full text-sm bg-white border border-zinc-200 rounded-lg p-2.5 focus:outline-none focus:border-zinc-950"
                        />

                        {line.lastAudioDataUrl && (
                          <WaveformPlayer
                            audioDataUrl={line.lastAudioDataUrl}
                            title={`Turn #${idx + 1} · ${line.speakerSlot === "speaker1" ? speaker1?.name : speaker2?.name}`}
                            meta={
                              line.lastDurationSec
                                ? formatDuration(line.lastDurationSec)
                                : undefined
                            }
                            compact
                            accentColor={line.speakerSlot === "speaker1" ? "orange" : "dark"}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>

                {dialogueProgress && (
                  <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3 space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-zinc-700 tabular-nums">
                      <span>{dialogueProgress.detail}</span>
                      <span className="font-mono">{Math.round(dialogueProgress.percent)}%</span>
                    </div>
                    <div className="h-1.5 bg-zinc-200 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-orange-600 transition-all"
                        style={{ width: `${Math.max(4, Math.min(100, dialogueProgress.percent))}%` }}
                      />
                    </div>
                  </div>
                )}

                {dialogueError && (
                  <div className="text-xs text-red-900 bg-red-50 border border-red-200 rounded-lg p-3">
                    {dialogueError}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                  {isSynthesizingDialogue && (
                    <button
                      type="button"
                      onClick={handleCancelDialogue}
                      className="inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" />
                      Cancel
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isSynthesizingDialogue}
                    onClick={() => void handleGenerateDialogue()}
                    className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <Sparkles className="w-4 h-4" />
                    {isSynthesizingDialogue
                      ? "Synthesizing Dialogue..."
                      : "Generate & Stitch Full Dialogue"}
                  </button>
                </div>
              </div>

              {dialogueOutputUrl && dialogueOutputMeta && (
                <div className="border border-zinc-200 bg-white rounded-xl p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-zinc-950">
                        Mastered Dialogue Output
                      </h3>
                      <p className="text-xs text-zinc-500 tabular-nums">
                        {dialogueOutputMeta.turnsCount} turns ·{" "}
                        {dialogueOutputMeta.sampleRate / 1000} kHz ·{" "}
                        {formatDuration(dialogueOutputMeta.durationSec)}
                      </p>
                    </div>
                    {dialogueOutputItem && (
                      <button
                        type="button"
                        onClick={() => onSendToMixerVoice(dialogueOutputItem.id)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg cursor-pointer"
                      >
                        <Sliders className="w-3.5 h-3.5" />
                        Send to Studio Mixer
                      </button>
                    )}
                  </div>
                  <WaveformPlayer
                    audioDataUrl={dialogueOutputUrl}
                    title={dialogueOutputItem?.title || "Cloned Dialogue"}
                    downloadName="sonance-cloned-dialogue"
                    accentColor="orange"
                  />
                </div>
              )}
            </>
          )}
        </div>
      )}

      {activeTab === "engine-setup" && (
        <EngineSetupDiagnostics
          config={effectiveConfig}
          diagnosticsHistory={diagnosticsHistory}
          onUpdateConfig={onUpdateLocalEngineConfig}
          onRecordDiagnostic={onRecordDiagnostic}
          onClearDiagnostics={onClearDiagnostics}
        />
      )}
    </div>
  );
}
