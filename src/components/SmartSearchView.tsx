import { useEffect, useRef, useState } from "react";
import { ImagePlus, Mic, Music, Pause, Play, RotateCcw, Search, Sliders, Upload, X } from "lucide-react";
import { HINGLISH_REEL_PRESETS, STARTER_BLUEPRINTS, type LibraryItem, type VoiceStyleProfile } from "../types/studio";
import { fileToBase64, formatDuration, getAudioDataUrl, stripDataUrlPrefix } from "../utils/audioStorage";
import { extractCompactWavForAnalysis } from "../utils/audioMixer";
import { safeFetchJson } from "../utils/apiClient";
import { generateLocalUnderscoreWav, pickStyleFromPrompt } from "../utils/audioSynth";
import { WaveformPlayer } from "./WaveformPlayer";

interface SmartSearchViewProps {
  library: LibraryItem[];
  voiceProfiles: VoiceStyleProfile[];
  deletedVoiceProfiles: VoiceStyleProfile[];
  preselectedAudioItem?: { item: LibraryItem; dataUrl: string } | null;
  onCacheEmbeddings: (computed: Record<string, number[]>) => void;
  onUseBlueprintPrompt: (prompt: string, bpm?: number) => void;
  onLoadIntoMixer: (item: LibraryItem) => void;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
  onUseToneInVoiceStudio: (profile: VoiceStyleProfile, libraryItemId?: string) => void;
}

interface RankedMatch {
  item: LibraryItem;
  score: number;
  reason: string;
}

const QUICK_MATCH_CHIPS = [
  {
    label: "Hinglish Comedy Reel",
    query: "hinglish comedy reel groovy upbeat rhodes 92 bpm",
  },
  {
    label: "Calm Podcast Bed",
    query: "warm podcast storytelling lo-fi rhodes calm conversational",
  },
  {
    label: "Dramatic Story Reveal",
    query: "cinematic dramatic piano cello warm storytelling 84 bpm",
  },
  {
    label: "High-Energy Tech Hook",
    query: "optimistic clean acoustic morning upbeat creator hook 98 bpm",
  },
];

function computeLocalSmartMatch(
  query: string,
  items: LibraryItem[]
): RankedMatch[] {
  const tokens = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const bpmMatch = query.match(/(\d{2,3})\s*bpm/i);
  const targetBpm = bpmMatch ? Number(bpmMatch[1]) : null;

  return items
    .map((item) => {
      const haystack = [
        item.title,
        item.subtitle,
        item.promptOrTranscript,
        item.mood || "",
        item.tags.join(" "),
        item.bpm ? `${item.bpm} bpm` : "",
      ]
        .join(" ")
        .toLowerCase();

      const matchedTokens: string[] = [];
      let rawHits = 0;

      for (const tok of tokens) {
        if (haystack.includes(tok)) {
          matchedTokens.push(tok);
          rawHits += item.title.toLowerCase().includes(tok) || item.tags.some((t) => t.toLowerCase().includes(tok))
            ? 1.5
            : 1.0;
        }
      }

      let score = tokens.length > 0 ? Math.min(0.97, 0.22 + (rawHits / Math.max(2, tokens.length)) * 0.72) : 0.5;

      if (targetBpm && item.bpm) {
        const diff = Math.abs(targetBpm - item.bpm);
        if (diff <= 10) score = Math.min(0.99, score + 0.14);
        else if (diff <= 20) score = Math.min(0.95, score + 0.06);
      }

      if (item.hasAudio) {
        score = Math.min(0.99, score + 0.04);
      }

      const reasonParts: string[] = [];
      if (matchedTokens.length > 0) {
        reasonParts.push(`Matches: ${matchedTokens.slice(0, 3).join(", ")}`);
      }
      if (item.bpm) reasonParts.push(`${item.bpm} BPM`);
      if (item.mood) reasonParts.push(item.mood.split(",")[0]);

      return {
        item,
        score: Number(score.toFixed(4)),
        reason: reasonParts.join(" · ") || item.subtitle,
      };
    })
    .sort((a, b) => b.score - a.score);
}

export function SmartSearchView({
  library,
  voiceProfiles,
  deletedVoiceProfiles,
  preselectedAudioItem,
  onCacheEmbeddings,
  onUseBlueprintPrompt,
  onLoadIntoMixer,
  onUseInVoiceStudio,
  onUseToneInVoiceStudio,
}: SmartSearchViewProps) {
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  const [queryText, setQueryText] = useState("");
  const [queryAudioName, setQueryAudioName] = useState("");
  const [queryAudioBase64, setQueryAudioBase64] = useState("");
  const [queryAudioMime, setQueryAudioMime] = useState("");

  const [queryImagePreview, setQueryImagePreview] = useState("");
  const [queryImageBase64, setQueryImageBase64] = useState("");
  const [queryImageMime, setQueryImageMime] = useState("");

  const [isSearching, setIsSearching] = useState(false);
  const [matchModeNote, setMatchModeNote] = useState("");
  const [error, setError] = useState("");
  const [rankedMatches, setRankedMatches] = useState<RankedMatch[]>([]);
  const [kindFilter, setKindFilter] = useState<
    "all" | "library" | "voice" | "music" | "mix" | "blueprint"
  >("all");

  const auditionSectionRef = useRef<HTMLDivElement | null>(null);
  const previewCacheRef = useRef<Map<string, string>>(new Map());
  const [auditionUrl, setAuditionUrl] = useState<string>("");
  const [auditionTitle, setAuditionTitle] = useState<string>("");
  const [auditionItem, setAuditionItem] = useState<LibraryItem | null>(null);
  const [loadingAuditionId, setLoadingAuditionId] = useState<string>("");
  const [isAuditionPlaying, setIsAuditionPlaying] = useState<boolean>(false);
  const [playCommand, setPlayCommand] = useState<{ key: number; action: "play" | "pause" } | null>(
    null
  );
  const [blueprintEmbeddings, setBlueprintEmbeddings] = useState<Record<string, number[]>>({});

  const deletedById = new Map(deletedVoiceProfiles.map((p) => [p.id, p]));
  const activeById = new Map(voiceProfiles.map((p) => [p.id, p]));
  const presetById = new Map(HINGLISH_REEL_PRESETS.map((p) => [p.id, p]));

  const toneProfileByItemId = new Map<
    string,
    { profile: VoiceStyleProfile; isDeleted: boolean; realLibraryItemId?: string }
  >();

  const enrichedLibrary: LibraryItem[] = library.map((item) => {
    const pid = item.voiceProfileId;
    const deletedProf = pid ? deletedById.get(pid) : undefined;
    const activeProf = pid ? activeById.get(pid) : undefined;
    const presetProf = pid ? presetById.get(pid) : undefined;
    const resolvedProf = activeProf || deletedProf || presetProf || item.voiceProfileSnapshot;
    if (resolvedProf) {
      toneProfileByItemId.set(item.id, {
        profile: resolvedProf,
        isDeleted: Boolean(deletedProf && !activeProf) || Boolean(item.voiceProfileSnapshot && pid && !activeProf && !presetProf),
        realLibraryItemId: item.hasAudio ? item.id : undefined,
      });
    }
    return resolvedProf && !item.voiceProfileSnapshot
      ? { ...item, voiceProfileSnapshot: resolvedProf }
      : item;
  });

  const linkedProfileIds = new Set(
    library.map((i) => i.voiceProfileId).filter(Boolean) as string[]
  );

  const toneToCatalogItem = (p: VoiceStyleProfile, isDeleted: boolean): LibraryItem => {
    const syntheticId = `${isDeleted ? "tone-deleted" : "tone-active"}-${p.id}`;
    toneProfileByItemId.set(syntheticId, { profile: p, isDeleted });
    return {
      id: syntheticId,
      kind: "voice",
      title: p.name,
      subtitle: `${isDeleted ? "Deleted Tone (Recoverable)" : p.isBuiltInPreset ? "Commercial-Safe Preset Tone" : "Saved Cloned Tone"} · ${p.gender} · ${p.closestVoiceLabel || p.closestPrebuiltVoice}${p.similarityScore ? ` · ${p.similarityScore}% match` : ""}`,
      promptOrTranscript: p.referenceTranscript || p.voiceDesignStyle || p.toneSummary,
      tags: [
        "voice",
        "tone",
        isDeleted ? "recoverable" : "saved-tone",
        (p.gender || "male").toLowerCase(),
        (p.languageMix || "hinglish").toLowerCase(),
        p.closestPrebuiltVoice.toLowerCase(),
      ],
      createdAt: p.createdAt,
      mimeType: "audio/wav",
      hasAudio: false,
      mood: p.toneSummary || p.energyLevel,
      voiceProfileId: p.id,
      voiceName: p.closestPrebuiltVoice,
      voiceProfileSnapshot: p,
    };
  };

  const extraToneItems: LibraryItem[] = [
    ...deletedVoiceProfiles.map((p) => toneToCatalogItem(p, true)),
    ...voiceProfiles
      .filter((p) => !linkedProfileIds.has(p.id))
      .map((p) => toneToCatalogItem(p, false)),
    ...HINGLISH_REEL_PRESETS
      .filter((p) => !linkedProfileIds.has(p.id))
      .map((p) => toneToCatalogItem(p, false)),
  ];

  const allCatalogItems: LibraryItem[] = [
    ...enrichedLibrary,
    ...extraToneItems,
    ...STARTER_BLUEPRINTS.map((bp) =>
      blueprintEmbeddings[bp.id] ? { ...bp, embedding: blueprintEmbeddings[bp.id] } : bp
    ),
  ];

  const runSearch = async (override?: {
    text?: string;
    audioBase64?: string;
    audioMime?: string;
    imageBase64?: string;
    imageMime?: string;
    forceAi?: boolean;
  }) => {
    const qText = override?.text ?? queryText;
    const qAudio = override?.audioBase64 ?? queryAudioBase64;
    const qAudioMime = override?.audioMime ?? queryAudioMime;
    const qImg = override?.imageBase64 ?? queryImageBase64;
    const qImgMime = override?.imageMime ?? queryImageMime;
    const useAi = Boolean(qAudio || qImg || override?.forceAi);

    if (!qText.trim() && !qAudio && !qImg) {
      setError("Enter a mood or topic, pick a quick preset, or upload audio/image to match.");
      return;
    }

    setError("");

    // Always run instant local match immediately (0 API calls, instant feedback)
    if (qText.trim() && !useAi) {
      const localRanked = computeLocalSmartMatch(qText, allCatalogItems);
      setRankedMatches(localRanked);
      setMatchModeNote("Matched instantly offline by mood, tags & BPM (0 API quota used)");
      return;
    }

    setIsSearching(true);
    setMatchModeNote("");

    try {
      const payloadItems = allCatalogItems.map((item) => ({
        id: item.id,
        text: `${item.title}. ${item.subtitle}. ${item.promptOrTranscript}. ${item.mood || ""} ${item.tags.join(" ")}`.slice(
          0,
          1200
        ),
        embedding: item.embedding,
      }));

      const data = await safeFetchJson<{
        matches?: Array<{ id: string; score: number }>;
        computedEmbeddings?: Record<string, number[]>;
      }>("/api/search/match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          queryText: qText,
          queryAudioBase64: qAudio || undefined,
          queryAudioMimeType: qAudioMime || undefined,
          queryImageBase64: qImg || undefined,
          queryImageMimeType: qImgMime || undefined,
          items: payloadItems,
        }),
      });

      if (data.computedEmbeddings && Object.keys(data.computedEmbeddings).length > 0) {
        onCacheEmbeddings(data.computedEmbeddings);
        setBlueprintEmbeddings((prev) => ({ ...prev, ...data.computedEmbeddings }));
      }

      const byId = new Map(allCatalogItems.map((i) => [i.id, i]));
      const ranked: RankedMatch[] = (data.matches || [])
        .map((m: { id: string; score: number }) => {
          const item = byId.get(m.id);
          return item
            ? {
                item,
                score: m.score,
                reason: [item.mood?.split(",")[0], item.bpm ? `${item.bpm} BPM` : "", item.kind === "music" ? "BG Bed" : item.kind === "voice" ? "Voice" : ""]
                  .filter(Boolean)
                  .join(" · "),
              }
            : null;
        })
        .filter(Boolean) as RankedMatch[];

      setRankedMatches(ranked);
      setMatchModeNote("Deep Multimodal AI Match (audio, mood & style similarity)");
    } catch {
      // Seamless local fallback if Gemini embedding quota is busy
      if (qText.trim()) {
        setRankedMatches(computeLocalSmartMatch(qText, allCatalogItems));
        setMatchModeNote("Gemini embedding quota busy — matched locally by mood, tags & BPM");
      } else {
        setError("Attach a short text mood alongside your audio/image for offline matching, or retry AI Match in a moment.");
      }
    } finally {
      setIsSearching(false);
    }
  };

  useEffect(() => {
    if (preselectedAudioItem) {
      const { base64, mimeType } = stripDataUrlPrefix(preselectedAudioItem.dataUrl);
      const q = preselectedAudioItem.item.mood || preselectedAudioItem.item.title;
      setQueryText(q);
      setQueryAudioName(preselectedAudioItem.item.title);
      setQueryAudioBase64(base64);
      setQueryAudioMime(mimeType);
      void runSearch({
        text: q,
        audioBase64: base64,
        audioMime: mimeType,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preselectedAudioItem]);

  const handleAudioQueryPick = async (file?: File) => {
    if (!file) return;
    const { base64, dataUrl } = await fileToBase64(file);
    let finalBase64 = base64;
    let finalMime = file.type || "audio/mpeg";
    if (base64.length > 3 * 1024 * 1024) {
      const compact = await extractCompactWavForAnalysis(dataUrl, 20);
      if (compact) {
        finalBase64 = compact.base64;
        finalMime = compact.mimeType;
      }
    }
    setQueryAudioName(file.name);
    setQueryAudioBase64(finalBase64);
    setQueryAudioMime(finalMime);
  };

  const handleImageQueryPick = async (file?: File) => {
    if (!file) return;
    const { base64, dataUrl } = await fileToBase64(file);
    setQueryImagePreview(dataUrl);
    setQueryImageBase64(base64);
    setQueryImageMime(file.type || "image/jpeg");
  };

  const handleAudition = async (item: LibraryItem) => {
    setError("");
    if (auditionItem?.id === item.id && auditionUrl) {
      setPlayCommand({
        key: Date.now(),
        action: isAuditionPlaying ? "pause" : "play",
      });
      return;
    }

    setLoadingAuditionId(item.id);
    try {
      let url = previewCacheRef.current.get(item.id) || null;
      if (!url && item.hasAudio) {
        url = await getAudioDataUrl(item.id);
      }
      if (!url && (item.kind === "music" || item.kind === "blueprint")) {
        const rendered = await generateLocalUnderscoreWav({
          style: pickStyleFromPrompt(`${item.title} ${item.mood || ""} ${item.promptOrTranscript}`),
          bpm: item.bpm || 96,
          durationSec: 15,
          promptHint: item.promptOrTranscript,
        });
        url = rendered.dataUrl;
        previewCacheRef.current.set(item.id, url);
      }

      if (!url) {
        setError(
          `Saved audio bytes for "${item.title}" were not found in browser storage. Click "Clone / Use Voice" to regenerate audio with this exact tone.`
        );
        return;
      }

      previewCacheRef.current.set(item.id, url);
      setAuditionUrl(url);
      setAuditionTitle(item.title);
      setAuditionItem(item);
      setPlayCommand({ key: Date.now(), action: "play" });
      setTimeout(() => {
        auditionSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 40);
    } catch {
      setError(`Could not load audio preview for "${item.title}".`);
    } finally {
      setLoadingAuditionId("");
    }
  };

  const displayedRows = (
    rankedMatches.length > 0
      ? rankedMatches
      : allCatalogItems.map((item) => ({
          item,
          score: null as number | null,
          reason: item.subtitle,
        }))
  ).filter(({ item }) => {
    if (kindFilter === "all") return true;
    if (kindFilter === "library") return item.hasAudio;
    if (kindFilter === "voice") return item.kind === "voice" || item.kind === "uploaded";
    if (kindFilter === "music") return item.kind === "music" && item.hasAudio;
    if (kindFilter === "mix") return item.kind === "mix";
    if (kindFilter === "blueprint") return !item.hasAudio;
    return true;
  });

  return (
    <div className="space-y-8">
      <div className="border-b border-zinc-200 pb-6">
        <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-zinc-950">
          Smart Match — Find Best BG Music & Voices
        </h1>
        <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
          Not sure which background track fits your voiceover or reel? Click a mood preset below, describe your scene, or drop a reference audio clip to rank the best matching tracks and load them straight into Studio Mixer.
        </p>
      </div>

      {/* Query Bar */}
      <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-zinc-500 mr-1">Quick Match:</span>
          {QUICK_MATCH_CHIPS.map((chip) => (
            <button
              key={chip.label}
              type="button"
              onClick={() => {
                setQueryText(chip.query);
                void runSearch({ text: chip.query, forceAi: false });
              }}
              className="px-3 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
            >
              {chip.label}
            </button>
          ))}
        </div>

        <div className="flex flex-col md:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={queryText}
              onChange={(e) => {
                const val = e.target.value;
                setQueryText(val);
                if (val.trim().length >= 2 && !queryAudioBase64 && !queryImageBase64) {
                  setRankedMatches(computeLocalSmartMatch(val, allCatalogItems));
                  setMatchModeNote("Instant offline match by mood, tags & BPM");
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
              placeholder="Describe your reel mood, tempo, or topic (e.g. Hinglish comedy reel 95 BPM)..."
              className="w-full pl-10 pr-4 py-2.5 text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-950"
            />
          </div>
          <button
            type="button"
            disabled={isSearching}
            onClick={() => runSearch()}
            className="px-5 py-2.5 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {isSearching ? "Matching..." : "Find Matches"}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            onClick={() => audioInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            {queryAudioName ? `Audio: ${queryAudioName}` : "Match by Reference MP3"}
          </button>
          <input
            ref={audioInputRef}
            type="file"
            accept="audio/*,.mp3,.wav,.m4a,.ogg"
            className="hidden"
            onChange={(e) => {
              void handleAudioQueryPick(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {queryAudioBase64 && (
            <button
              type="button"
              aria-label="Clear audio query"
              onClick={() => {
                setQueryAudioName("");
                setQueryAudioBase64("");
                setQueryAudioMime("");
              }}
              className="p-1 text-zinc-400 hover:text-zinc-900 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
          >
            <ImagePlus className="w-3.5 h-3.5" />
            {queryImagePreview ? "Mood Image Attached" : "Match by Mood Image"}
          </button>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              void handleImageQueryPick(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {queryImagePreview && (
            <div className="flex items-center gap-1.5">
              <img
                src={queryImagePreview}
                alt="Query mood"
                referrerPolicy="no-referrer"
                className="w-7 h-7 rounded object-cover border border-zinc-200"
              />
              <button
                type="button"
                aria-label="Clear image query"
                onClick={() => {
                  setQueryImagePreview("");
                  setQueryImageBase64("");
                  setQueryImageMime("");
                }}
                className="p-1 text-zinc-400 hover:text-zinc-900 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="text-xs text-zinc-500 ml-auto">
            {matchModeNote || `${allCatalogItems.length} tracks & blueprints ready`}
          </div>
        </div>
      </div>

      {error && (
        <div className="border border-red-200 bg-red-50 text-red-800 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {auditionUrl && (
        <div ref={auditionSectionRef} className="space-y-2.5">
          <WaveformPlayer
            audioDataUrl={auditionUrl}
            title={auditionTitle}
            meta={auditionItem?.hasAudio ? "Matched Audio Preview" : "15s Instant Blueprint Preview"}
            compact
            externalPlayCommand={playCommand}
            onPlayStateChange={setIsAuditionPlaying}
          />
          {auditionItem && (
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => onUseInVoiceStudio(auditionItem, auditionUrl)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer"
              >
                <Mic className="w-3.5 h-3.5" />
                {auditionItem.kind === "music"
                  ? `Voice Over "${auditionItem.title}"`
                  : `Clone "${auditionItem.title}" Voice`}
              </button>
              <button
                type="button"
                onClick={() => onLoadIntoMixer(auditionItem)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
              >
                <Sliders className="w-3.5 h-3.5" />
                Load in Studio Mixer
              </button>
              <button
                type="button"
                onClick={() =>
                  onUseBlueprintPrompt(
                    auditionItem.promptOrTranscript || auditionItem.mood || auditionItem.title,
                    auditionItem.bpm
                  )
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-zinc-800 bg-white border border-zinc-200 hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
              >
                <Music className="w-3.5 h-3.5" />
                Open in Music Studio
              </button>
            </div>
          )}
        </div>
      )}

      {/* Results List */}
      <div className="border border-zinc-200 bg-white rounded-xl overflow-hidden">
        <div className="px-6 py-3.5 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-3 text-xs font-medium text-zinc-500">
          <span>
            {rankedMatches.length > 0
              ? `Best Matches (${displayedRows.length})`
              : `Your Library & Ready-to-Render Music Blueprints (${displayedRows.length})`}
          </span>
          <div className="inline-flex flex-wrap items-center gap-1 p-0.5 bg-zinc-100 rounded-md">
            {(
              [
                { id: "all", label: "All" },
                { id: "library", label: "My Saved Audio" },
                { id: "voice", label: "Voices" },
                { id: "mix", label: "Mixes" },
                { id: "music", label: "BG Beds" },
                { id: "blueprint", label: "Blueprints" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setKindFilter(tab.id)}
                className={`px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                  kindFilter === tab.id
                    ? "bg-white text-zinc-950 shadow-xs"
                    : "text-zinc-500 hover:text-zinc-900"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="divide-y divide-zinc-100">
          {displayedRows.map(({ item, score, reason }) => {
            const toneEntry = toneProfileByItemId.get(item.id);
            const isRecoverableDeleted = Boolean(toneEntry?.isDeleted);
            const isToneCard = item.id.startsWith("tone-active-") || item.id.startsWith("tone-deleted-");

            return (
              <div
                key={item.id}
                className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-zinc-50 transition-colors"
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  {item.coverImage ? (
                    <img
                      src={item.coverImage}
                      alt={item.title}
                      referrerPolicy="no-referrer"
                      className="w-11 h-11 rounded-lg object-cover border border-zinc-200 shrink-0"
                    />
                  ) : (
                    <div
                      className={`w-11 h-11 rounded-lg flex items-center justify-center shrink-0 ${
                        isRecoverableDeleted
                          ? "bg-amber-100 text-amber-700"
                          : item.kind === "voice"
                            ? "bg-orange-50 text-orange-600"
                            : "bg-zinc-100 text-zinc-600"
                      }`}
                    >
                      {item.kind === "voice" ? (
                        <Mic className="w-4 h-4" />
                      ) : (
                        <Music className="w-4 h-4" />
                      )}
                    </div>
                  )}

                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-zinc-950 truncate">{item.title}</div>
                    <div className="text-xs text-zinc-500 mt-0.5 truncate">
                      {reason || item.subtitle}
                      {item.durationSec ? ` · ${formatDuration(item.durationSec)}` : ""}
                    </div>
                    <p className="text-xs text-zinc-600 mt-1 line-clamp-1">
                      {item.promptOrTranscript}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {score !== null && (
                    <span className="font-mono text-xs font-medium text-orange-700 tabular-nums mr-1">
                      {Math.max(0, Math.round(score * 1000) / 10).toFixed(0)}% match
                    </span>
                  )}

                  {item.hasAudio ? (
                    <>
                      <button
                        type="button"
                        disabled={loadingAuditionId === item.id}
                        onClick={() => void handleAudition(item)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                          auditionItem?.id === item.id && isAuditionPlaying
                            ? "text-white bg-zinc-950 hover:bg-zinc-800"
                            : "text-zinc-800 bg-zinc-100 hover:bg-zinc-200"
                        }`}
                      >
                        {auditionItem?.id === item.id && isAuditionPlaying ? (
                          <Pause className="w-3.5 h-3.5" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {loadingAuditionId === item.id
                          ? "Loading..."
                          : auditionItem?.id === item.id && isAuditionPlaying
                            ? "Pause"
                            : "Play"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (toneEntry) {
                            onUseToneInVoiceStudio(toneEntry.profile, item.id);
                          } else {
                            onUseInVoiceStudio(
                              item,
                              item.id === auditionItem?.id ? auditionUrl : undefined
                            );
                          }
                        }}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                          isRecoverableDeleted
                            ? "bg-amber-600 hover:bg-amber-700"
                            : "bg-orange-600 hover:bg-orange-700"
                        }`}
                      >
                        {isRecoverableDeleted ? (
                          <RotateCcw className="w-3.5 h-3.5" />
                        ) : (
                          <Mic className="w-3.5 h-3.5" />
                        )}
                        {item.kind === "music"
                          ? "Voice Over"
                          : isRecoverableDeleted
                            ? "Recover & Use Voice"
                            : "Clone / Use Voice"}
                      </button>
                      <button
                        type="button"
                        onClick={() => onLoadIntoMixer(item)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Sliders className="w-3.5 h-3.5" />
                        To Mixer
                      </button>
                    </>
                  ) : isToneCard && toneEntry ? (
                    <button
                      type="button"
                      onClick={() => onUseToneInVoiceStudio(toneEntry.profile)}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                        isRecoverableDeleted
                          ? "bg-amber-600 hover:bg-amber-700"
                          : "bg-orange-600 hover:bg-orange-700"
                      }`}
                    >
                      {isRecoverableDeleted ? (
                        <RotateCcw className="w-3.5 h-3.5" />
                      ) : (
                        <Mic className="w-3.5 h-3.5" />
                      )}
                      {isRecoverableDeleted ? "Recover & Use Tone" : "Use Tone in Studio"}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={loadingAuditionId === item.id}
                        onClick={() => void handleAudition(item)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                          auditionItem?.id === item.id && isAuditionPlaying
                            ? "text-white bg-zinc-950 hover:bg-zinc-800"
                            : "text-zinc-800 bg-zinc-100 hover:bg-zinc-200"
                        }`}
                      >
                        {auditionItem?.id === item.id && isAuditionPlaying ? (
                          <Pause className="w-3.5 h-3.5" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {loadingAuditionId === item.id
                          ? "Rendering..."
                          : auditionItem?.id === item.id && isAuditionPlaying
                            ? "Pause"
                            : "Play"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (toneEntry) {
                            onUseToneInVoiceStudio(toneEntry.profile);
                          } else {
                            onUseInVoiceStudio(item);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        {isRecoverableDeleted ? "Recover Tone" : "Clone Mood"}
                      </button>
                      <button
                        type="button"
                        onClick={() => onUseBlueprintPrompt(item.promptOrTranscript, item.bpm)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Music className="w-3.5 h-3.5" />
                        Render Free BG Track
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
