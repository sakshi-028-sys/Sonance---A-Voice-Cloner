import { useEffect, useRef, useState } from "react";
import { Mic, Music, Pause, Play, Search, Sliders, Upload, X } from "lucide-react";
import {
  STARTER_BLUEPRINTS,
  type ClonedVoiceProfile,
  type LibraryItem,
} from "../types/studio";
import { fileToBase64, formatDuration, getAudioDataUrl } from "../utils/audioStorage";
import { extractCompactWavForAnalysis } from "../utils/audioMixer";
import { generateLocalUnderscoreWav, pickStyleFromPrompt } from "../utils/audioSynth";
import { WaveformPlayer } from "./WaveformPlayer";

interface SmartSearchViewProps {
  library: LibraryItem[];
  clonedVoices?: ClonedVoiceProfile[];
  preselectedAudioItem?: { item: LibraryItem; dataUrl: string } | null;
  onCacheEmbeddings: (computed: Record<string, number[]>) => void;
  onUseBlueprintPrompt: (prompt: string, bpm?: number) => void;
  onLoadIntoMixer: (item: LibraryItem) => void;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
  onUseClonedVoice?: (profile: ClonedVoiceProfile) => void;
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

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 1e-8 ? dot / denom : 0;
}

function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function buildAcousticVector(stats: {
  estimatedPitchHz?: number;
  rms?: number;
  onsetRatePerSec?: number;
  pauseRatio?: number;
  bpm?: number;
  zcrHz?: number;
}): number[] {
  return [
    Math.min(1, (stats.estimatedPitchHz || 140) / 300),
    Math.min(1, (stats.rms || 0.1) * 4),
    Math.min(1, (stats.onsetRatePerSec || 2) / 5),
    Math.min(1, stats.pauseRatio || 0.2),
    Math.min(1, (stats.bpm || 96) / 160),
    Math.min(1, (stats.zcrHz || 1200) / 2500),
  ];
}

function computeLocalHybridMatch(
  query: string,
  queryVector: number[] | null,
  items: LibraryItem[]
): RankedMatch[] {
  const tokens = tokenize(query);
  const bpmMatch = query.match(/(\d{2,3})\s*bpm/i);
  const targetBpm = bpmMatch ? Number(bpmMatch[1]) : null;

  // Build simple IDF weighting across the local catalog
  const docCount = Math.max(1, items.length);
  const df = new Map<string, number>();
  const itemHaystacks = items.map((item) => {
    const text = [
      item.title,
      item.subtitle,
      item.promptOrTranscript,
      item.mood || "",
      item.tags.join(" "),
      item.bpm ? `${item.bpm} bpm` : "",
    ]
      .join(" ")
      .toLowerCase();
    for (const tok of new Set(tokens)) {
      if (text.includes(tok)) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
    return text;
  });

  return items
    .map((item, idx) => {
      const haystack = itemHaystacks[idx];
      const matchedTokens: string[] = [];
      let weightedHits = 0;
      let maxPossible = 0;

      for (const tok of tokens) {
        const idf = Math.log(1 + docCount / (1 + (df.get(tok) || 0)));
        const boost =
          item.title.toLowerCase().includes(tok) ||
          item.tags.some((t) => t.toLowerCase().includes(tok))
            ? 1.5
            : 1.0;
        maxPossible += idf;
        if (haystack.includes(tok)) {
          matchedTokens.push(tok);
          weightedHits += idf * boost;
        }
      }

      const textScore =
        tokens.length > 0 && maxPossible > 0
          ? Math.min(1, weightedHits / (maxPossible * 1.15))
          : 0.45;

      let audioSim: number | null = null;
      if (queryVector && item.embedding && item.embedding.length >= 4) {
        audioSim = Math.max(0, cosineSimilarity(queryVector, item.embedding));
      }

      let score =
        audioSim !== null && tokens.length > 0
          ? textScore * 0.48 + audioSim * 0.52
          : audioSim !== null
            ? audioSim
            : textScore;

      if (targetBpm && item.bpm) {
        const diff = Math.abs(targetBpm - item.bpm);
        if (diff <= 10) score = Math.min(0.99, score + 0.14);
        else if (diff <= 20) score = Math.min(0.96, score + 0.06);
      }

      if (item.hasAudio) {
        score = Math.min(0.99, score + 0.03);
      }

      const reasonParts: string[] = [];
      if (audioSim !== null) reasonParts.push(`Acoustic ${(audioSim * 100).toFixed(0)}%`);
      if (matchedTokens.length > 0) reasonParts.push(`Matches: ${matchedTokens.slice(0, 3).join(", ")}`);
      if (item.bpm) reasonParts.push(`${item.bpm} BPM`);
      if (item.mood) reasonParts.push(item.mood.split(",")[0]);

      return {
        item,
        score: Number(Math.max(0, Math.min(0.99, score)).toFixed(4)),
        reason: reasonParts.join(" · ") || item.subtitle,
      };
    })
    .sort((a, b) => b.score - a.score);
}

export function SmartSearchView({
  library,
  clonedVoices = [],
  preselectedAudioItem,
  onCacheEmbeddings,
  onUseBlueprintPrompt,
  onLoadIntoMixer,
  onUseInVoiceStudio,
  onUseClonedVoice,
}: SmartSearchViewProps) {
  const audioInputRef = useRef<HTMLInputElement | null>(null);

  const [queryText, setQueryText] = useState("");
  const [queryAudioName, setQueryAudioName] = useState("");
  const [queryVector, setQueryVector] = useState<number[] | null>(null);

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

  const clonedVoiceMap = new Map(clonedVoices.map((cv) => [cv.id, cv]));

  const clonedVoiceCatalogItems: LibraryItem[] = clonedVoices.map((cv) => ({
    id: `cloned-ref-${cv.id}`,
    kind: "voice",
    title: cv.name,
    subtitle: `True Cloned Voice · ${cv.languageHint.toUpperCase()} · ${cv.speechDurationSec.toFixed(1)}s speech`,
    promptOrTranscript: cv.referenceTranscript || cv.sourceFileName,
    tags: ["voice", "true-clone", cv.languageHint, cv.preferredModel],
    createdAt: cv.updatedAt || cv.createdAt,
    durationSec: cv.speechDurationSec,
    mimeType: "audio/wav",
    hasAudio: true,
    clonedVoiceId: cv.id,
    embedding: cv.speakerConditioning
      ? buildAcousticVector({
          estimatedPitchHz: cv.speakerConditioning.estimatedPitchHz,
          rms: 0.14,
          onsetRatePerSec: 2.2,
          pauseRatio: 0.2,
          bpm: 96,
          zcrHz: 1100,
        })
      : undefined,
  }));

  const allCatalogItems: LibraryItem[] = [
    ...library,
    ...clonedVoiceCatalogItems,
    ...STARTER_BLUEPRINTS,
  ];

  const runSearch = async (override?: { text?: string; vector?: number[] | null }) => {
    const qText = override?.text ?? queryText;
    const qVec = override?.vector !== undefined ? override.vector : queryVector;

    if (!qText.trim() && !qVec) {
      setError("Enter a mood or topic, pick a quick preset, or attach a reference MP3 to match.");
      return;
    }

    setError("");
    setIsSearching(true);
    try {
      const ranked = computeLocalHybridMatch(qText, qVec, allCatalogItems);
      setRankedMatches(ranked);
      setMatchModeNote(
        qVec
          ? "Local hybrid TF-IDF + acoustic cosine match (100% on-device)"
          : "Instant offline TF-IDF match by mood, tags & BPM"
      );
    } finally {
      setIsSearching(false);
    }
  };

  useEffect(() => {
    if (preselectedAudioItem) {
      const q = preselectedAudioItem.item.mood || preselectedAudioItem.item.title;
      setQueryText(q);
      setQueryAudioName(preselectedAudioItem.item.title);
      void (async () => {
        const compact = await extractCompactWavForAnalysis(preselectedAudioItem.dataUrl, 20).catch(
          () => null
        );
        const vec = compact?.acoustics
          ? buildAcousticVector({
              estimatedPitchHz: compact.acoustics.estimatedPitchHz,
              rms: compact.acoustics.rms,
              onsetRatePerSec: compact.acoustics.onsetRatePerSec,
              pauseRatio: compact.acoustics.pauseRatio,
              bpm: preselectedAudioItem.item.bpm || 96,
              zcrHz: compact.acoustics.zcrHz,
            })
          : null;
        if (vec && !preselectedAudioItem.item.embedding?.length) {
          onCacheEmbeddings({ [preselectedAudioItem.item.id]: vec });
        }
        setQueryVector(vec);
        await runSearch({ text: q, vector: vec });
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preselectedAudioItem]);

  const handleAudioQueryPick = async (file?: File) => {
    if (!file) return;
    setError("");
    try {
      const { dataUrl } = await fileToBase64(file);
      const compact = await extractCompactWavForAnalysis(dataUrl, 20);
      if (!compact?.acoustics) {
        setError("Could not extract acoustic signature from that clip.");
        return;
      }
      const vec = buildAcousticVector({
        estimatedPitchHz: compact.acoustics.estimatedPitchHz,
        rms: compact.acoustics.rms,
        onsetRatePerSec: compact.acoustics.onsetRatePerSec,
        pauseRatio: compact.acoustics.pauseRatio,
        bpm: 96,
        zcrHz: compact.acoustics.zcrHz,
      });
      setQueryAudioName(file.name);
      setQueryVector(vec);
      await runSearch({ text: queryText, vector: vec });
    } catch {
      setError("Could not read that reference audio file.");
    }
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
      if (!url && item.id.startsWith("cloned-ref-") && item.clonedVoiceId) {
        const cv = clonedVoiceMap.get(item.clonedVoiceId);
        if (cv) {
          url = await getAudioDataUrl(cv.referenceAudioId);
        }
      }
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
          `Saved audio bytes for "${item.title}" were not found in browser storage. Re-upload the original recording to preview or clone its real speaker.`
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
    if (kindFilter === "library") return item.hasAudio && !item.id.startsWith("cloned-ref-");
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
          Smart Match — Offline Acoustic &amp; Mood Search
        </h1>
        <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
          Rank your saved audio assets, cloned voices, and background music blueprints locally using hybrid TF-IDF and acoustic cosine similarity — zero cloud APIs.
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
                void runSearch({ text: chip.query });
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
                if (val.trim().length >= 2 || queryVector) {
                  setRankedMatches(computeLocalHybridMatch(val, queryVector, allCatalogItems));
                  setMatchModeNote(
                    queryVector
                      ? "Local hybrid TF-IDF + acoustic cosine match"
                      : "Instant offline match by mood, tags & BPM"
                  );
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
              placeholder="Describe your reel mood, tempo, or voice (e.g. Hinglish comedy reel 95 BPM)..."
              className="w-full pl-10 pr-4 py-2.5 text-sm text-zinc-900 bg-zinc-50 border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-950"
            />
          </div>
          <button
            type="button"
            disabled={isSearching}
            onClick={() => void runSearch()}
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
          {queryVector && (
            <button
              type="button"
              aria-label="Clear audio query"
              onClick={() => {
                setQueryAudioName("");
                setQueryVector(null);
              }}
              className="p-1 text-zinc-400 hover:text-zinc-900 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}

          <div className="text-xs text-zinc-500 ml-auto">
            {matchModeNote || `${allCatalogItems.length} local tracks, clones & blueprints ready`}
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
                  : `Clone "${auditionItem.title}" Speaker (True AI)`}
              </button>
              {!auditionItem.id.startsWith("cloned-ref-") && (
                <button
                  type="button"
                  onClick={() => onLoadIntoMixer(auditionItem)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                >
                  <Sliders className="w-3.5 h-3.5" />
                  Load in Studio Mixer
                </button>
              )}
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
              : `Your Library, Cloned Voices & Music Blueprints (${displayedRows.length})`}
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
            const isClonedCard = item.id.startsWith("cloned-ref-") && Boolean(item.clonedVoiceId);
            const cv = isClonedCard && item.clonedVoiceId ? clonedVoiceMap.get(item.clonedVoiceId) : undefined;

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
                        item.kind === "voice"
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
                          if (cv && onUseClonedVoice) {
                            onUseClonedVoice(cv);
                          } else {
                            onUseInVoiceStudio(
                              item,
                              item.id === auditionItem?.id ? auditionUrl : undefined
                            );
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        {cv
                          ? "Use Cloned Voice"
                          : item.kind === "music"
                            ? "Voice Over"
                            : "Clone Speaker (True AI)"}
                      </button>
                      {!isClonedCard && (
                        <button
                          type="button"
                          onClick={() => onLoadIntoMixer(item)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Sliders className="w-3.5 h-3.5" />
                          To Mixer
                        </button>
                      )}
                    </>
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
