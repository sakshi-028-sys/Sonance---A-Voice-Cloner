import { useState } from "react";
import { Mic, Music, Play, RotateCcw, Search, Sliders, Trash2, X } from "lucide-react";
import { HINGLISH_REEL_PRESETS, type LibraryItem, type VoiceStyleProfile } from "../types/studio";
import { formatDuration, getAudioDataUrl } from "../utils/audioStorage";
import { WaveformPlayer } from "./WaveformPlayer";

interface LibraryDrawerProps {
  isOpen: boolean;
  items: LibraryItem[];
  voiceProfiles: VoiceStyleProfile[];
  deletedVoiceProfiles: VoiceStyleProfile[];
  onClose: () => void;
  onDeleteItem: (id: string) => void;
  onLoadIntoMixer: (item: LibraryItem) => void;
  onSearchSimilar: (item: LibraryItem, audioDataUrl: string) => void;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
  onUseToneInVoiceStudio: (profile: VoiceStyleProfile, libraryItemId?: string) => void;
  onRestoreVoiceProfile: (profile: VoiceStyleProfile) => void;
  onSendToMusic: (prompt: string, bpm?: number, autoGenerate?: boolean) => void;
}

export function LibraryDrawer({
  isOpen,
  items,
  voiceProfiles,
  deletedVoiceProfiles,
  onClose,
  onDeleteItem,
  onLoadIntoMixer,
  onSearchSimilar,
  onUseInVoiceStudio,
  onUseToneInVoiceStudio,
  onRestoreVoiceProfile,
  onSendToMusic,
}: LibraryDrawerProps) {
  const [drawerTab, setDrawerTab] = useState<"assets" | "tones">("assets");
  const [activeAudioUrl, setActiveAudioUrl] = useState("");
  const [activeTitle, setActiveTitle] = useState("");
  const [activeItem, setActiveItem] = useState<LibraryItem | null>(null);

  if (!isOpen) return null;

  const handlePlay = async (item: LibraryItem) => {
    const url = await getAudioDataUrl(item.id);
    if (url) {
      setActiveAudioUrl(url);
      setActiveTitle(item.title);
      setActiveItem(item);
    }
  };

  const handleSearch = async (item: LibraryItem) => {
    const url = await getAudioDataUrl(item.id);
    if (url) {
      onSearchSimilar(item, url);
      onClose();
    }
  };

  const handleUseInVoice = async (item: LibraryItem) => {
    const url = item.id === activeItem?.id && activeAudioUrl ? activeAudioUrl : await getAudioDataUrl(item.id);
    onUseInVoiceStudio(item, url || undefined);
    onClose();
  };

  const deletedIdSet = new Set(deletedVoiceProfiles.map((d) => d.id));
  const activeIdSet = new Set([...voiceProfiles, ...HINGLISH_REEL_PRESETS].map((p) => p.id));

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/25 backdrop-blur-[1px]">
      <div
        className="w-full max-w-lg bg-white h-full border-l border-zinc-200 flex flex-col shadow-xl"
        role="dialog"
        aria-label="Studio Audio Library"
      >
        <div className="px-6 py-4 border-b border-zinc-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-zinc-950">Project & Voice Tone Library</h2>
            <p className="text-xs text-zinc-500 mt-0.5 tabular-nums">
              {items.length} audio {items.length === 1 ? "asset" : "assets"} · {voiceProfiles.length} cloned tones
              {deletedVoiceProfiles.length > 0 ? ` · ${deletedVoiceProfiles.length} recoverable` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close library"
            className="p-2 text-zinc-500 hover:text-zinc-950 rounded-lg hover:bg-zinc-100 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 py-2.5 border-b border-zinc-200 bg-zinc-50 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setDrawerTab("assets")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              drawerTab === "assets"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Audio Assets ({items.length})
          </button>
          <button
            type="button"
            onClick={() => setDrawerTab("tones")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              drawerTab === "tones"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            Voice Tones & Recovery ({voiceProfiles.length + deletedVoiceProfiles.length + HINGLISH_REEL_PRESETS.length})
          </button>
        </div>

        {activeAudioUrl && (
          <div className="p-4 border-b border-zinc-200 bg-zinc-50 space-y-2.5">
            <WaveformPlayer audioDataUrl={activeAudioUrl} title={activeTitle} compact />
            {activeItem && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleUseInVoice(activeItem)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-md transition-colors cursor-pointer"
                >
                  <Mic className="w-3 h-3" />
                  Use Tone in Voice Studio
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onLoadIntoMixer(activeItem);
                    onClose();
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
                >
                  <Sliders className="w-3 h-3" />
                  Load in Mixer
                </button>
              </div>
            )}
          </div>
        )}

        <div className="flex-1 overflow-y-auto divide-y divide-zinc-100">
          {drawerTab === "tones" ? (
            <>
              {deletedVoiceProfiles.length > 0 && (
                <div className="p-4 bg-orange-50/70 space-y-2.5">
                  <div className="text-xs font-semibold text-orange-950">
                    Recently Deleted Voice Tones — Click to Recover ({deletedVoiceProfiles.length})
                  </div>
                  <div className="space-y-2">
                    {deletedVoiceProfiles.map((p) => (
                      <div
                        key={p.id}
                        className="p-3 bg-white border border-orange-200 rounded-lg flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-zinc-950 truncate">{p.name}</div>
                          <div className="text-[11px] text-zinc-500 truncate">
                            {p.gender} · {p.closestVoiceLabel || p.closestPrebuiltVoice} · {p.speechRateWpm} WPM
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            onRestoreVoiceProfile(p);
                            onUseToneInVoiceStudio(p);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-md transition-colors cursor-pointer shrink-0"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Recover & Use
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {voiceProfiles.length > 0 && (
                <div className="p-4 space-y-2">
                  <div className="text-xs font-semibold text-zinc-900">
                    Your Cloned Voice Tones ({voiceProfiles.length})
                  </div>
                  <div className="space-y-2">
                    {voiceProfiles.map((p) => (
                      <div
                        key={p.id}
                        className="p-3 border border-zinc-200 rounded-lg flex items-center justify-between gap-3 hover:bg-zinc-50"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-zinc-950 truncate">{p.name}</div>
                          <div className="text-[11px] text-zinc-500 truncate">
                            {p.gender} · {p.closestVoiceLabel || p.closestPrebuiltVoice} · {p.similarityScore ? `${p.similarityScore}% match · ` : ""}{p.speechRateWpm} WPM
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            onUseToneInVoiceStudio(p);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors cursor-pointer shrink-0"
                        >
                          <Mic className="w-3 h-3" />
                          Select Tone
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="p-4 space-y-2">
                <div className="text-xs font-semibold text-zinc-700">
                  Commercial-Safe Hinglish Studio Tones ({HINGLISH_REEL_PRESETS.length})
                </div>
                <div className="space-y-2">
                  {HINGLISH_REEL_PRESETS.map((p) => (
                    <div
                      key={p.id}
                      className="p-3 border border-zinc-200 rounded-lg flex items-center justify-between gap-3 hover:bg-zinc-50"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-zinc-950 truncate">{p.name}</div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          {p.gender} · {p.closestVoiceLabel || p.closestPrebuiltVoice} · {p.toneSummary}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onUseToneInVoiceStudio(p);
                          onClose();
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-md transition-colors cursor-pointer shrink-0"
                      >
                        <Mic className="w-3 h-3" />
                        Use Tone
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : items.length === 0 ? (
            <div className="p-10 text-center text-sm text-zinc-500">
              No saved audio assets yet. Upload an MP3, generate voiceover, or compose music to populate your library.
            </div>
          ) : (
            items.map((item) => {
              const needsRecovery =
                Boolean(item.voiceProfileId && deletedIdSet.has(item.voiceProfileId)) ||
                Boolean(item.voiceProfileSnapshot && item.voiceProfileId && !activeIdSet.has(item.voiceProfileId));
              return (
                <div key={item.id} className="p-5 hover:bg-zinc-50 transition-colors space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-zinc-950 truncate">{item.title}</div>
                      <div className="text-xs text-zinc-500 mt-0.5 truncate">
                        {item.subtitle}
                        {item.durationSec ? ` · ${formatDuration(item.durationSec)}` : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label="Delete item"
                      onClick={() => onDeleteItem(item.id)}
                      className="p-1.5 text-zinc-400 hover:text-red-600 transition-colors cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {item.hasAudio && (
                      <button
                        type="button"
                        onClick={() => handlePlay(item)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        Play
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleUseInVoice(item)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-md transition-colors cursor-pointer"
                    >
                      {needsRecovery ? <RotateCcw className="w-3 h-3" /> : <Mic className="w-3 h-3" />}
                      {needsRecovery
                        ? "Recover Tone in Studio"
                        : item.kind === "music"
                          ? "Voice Over"
                          : "Use Tone in Studio"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onLoadIntoMixer(item);
                        onClose();
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors cursor-pointer"
                    >
                      <Sliders className="w-3 h-3" />
                      Load in Mixer
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onSendToMusic(item.promptOrTranscript || item.mood || item.title, item.bpm, false);
                        onClose();
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 border border-zinc-200 bg-white hover:bg-zinc-50 rounded-md transition-colors cursor-pointer"
                    >
                      <Music className="w-3 h-3" />
                      To Music
                    </button>
                    {item.hasAudio && (
                      <button
                        type="button"
                        onClick={() => handleSearch(item)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 border border-zinc-200 bg-white hover:bg-zinc-50 rounded-md transition-colors cursor-pointer"
                      >
                        <Search className="w-3 h-3" />
                        Find Similar
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
