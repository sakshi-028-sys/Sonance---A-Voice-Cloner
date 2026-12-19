import { useState } from "react";
import { Mic, Music, Play, Search, Sliders, Trash2, X } from "lucide-react";
import {
  inferTrackRole,
  type ClonedVoiceProfile,
  type LibraryItem,
} from "../types/studio";
import { formatDuration, getAudioDataUrl } from "../utils/audioStorage";
import { WaveformPlayer } from "./WaveformPlayer";

interface LibraryDrawerProps {
  isOpen: boolean;
  items: LibraryItem[];
  clonedVoices?: ClonedVoiceProfile[];
  onClose: () => void;
  onDeleteItem: (id: string) => void;
  onLoadIntoMixer: (item: LibraryItem) => void;
  onSearchSimilar: (item: LibraryItem, audioDataUrl: string) => void;
  onUseInVoiceStudio: (item: LibraryItem, audioDataUrl?: string) => void;
  onUseClonedVoice?: (profile: ClonedVoiceProfile) => void;
  onSendToMusic: (prompt: string, bpm?: number, autoGenerate?: boolean) => void;
}

export function LibraryDrawer({
  isOpen,
  items,
  clonedVoices = [],
  onClose,
  onDeleteItem,
  onLoadIntoMixer,
  onSearchSimilar,
  onUseInVoiceStudio,
  onUseClonedVoice,
  onSendToMusic,
}: LibraryDrawerProps) {
  const [drawerTab, setDrawerTab] = useState<"assets" | "clones">("assets");
  const [activeAudioUrl, setActiveAudioUrl] = useState("");
  const [activeTitle, setActiveTitle] = useState("");
  const [activeItem, setActiveItem] = useState<LibraryItem | null>(null);
  const [drawerError, setDrawerError] = useState("");

  if (!isOpen) return null;

  const handlePlay = async (item: LibraryItem) => {
    setDrawerError("");
    const url = await getAudioDataUrl(item.id);
    if (!url) {
      setDrawerError(
        `Saved audio bytes for "${item.title}" were not found in browser storage. Please re-upload the original file.`
      );
      return;
    }
    setActiveAudioUrl(url);
    setActiveTitle(item.title);
    setActiveItem(item);
  };

  const handleSearch = async (item: LibraryItem) => {
    setDrawerError("");
    const url = await getAudioDataUrl(item.id);
    if (!url) {
      setDrawerError(
        `Audio bytes for "${item.title}" were not found in browser storage.`
      );
      return;
    }
    onSearchSimilar(item, url);
    onClose();
  };

  const handleUseInVoice = async (item: LibraryItem) => {
    const url =
      item.id === activeItem?.id && activeAudioUrl
        ? activeAudioUrl
        : await getAudioDataUrl(item.id);
    onUseInVoiceStudio(item, url || undefined);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/25 backdrop-blur-[1px]">
      <div
        className="w-full max-w-lg bg-white h-full border-l border-zinc-200 flex flex-col shadow-xl"
        role="dialog"
        aria-label="Studio Audio Library"
      >
        <div className="px-6 py-4 border-b border-zinc-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-zinc-950">Project Library &amp; Cloned Voices</h2>
            <p className="text-xs text-zinc-500 mt-0.5 tabular-nums">
              {items.length} audio {items.length === 1 ? "asset" : "assets"} · {clonedVoices.length} locked voice {clonedVoices.length === 1 ? "clone" : "clones"}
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
            onClick={() => setDrawerTab("clones")}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              drawerTab === "clones"
                ? "bg-white text-zinc-950 shadow-xs"
                : "text-zinc-600 hover:text-zinc-950"
            }`}
          >
            My Cloned Voices ({clonedVoices.length})
          </button>
        </div>

        {drawerError && (
          <div className="mx-4 mt-3 px-3 py-2 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg">
            {drawerError}
          </div>
        )}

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
                  {inferTrackRole(activeItem) === "music" ||
                  inferTrackRole(activeItem) === "music-mix" ||
                  inferTrackRole(activeItem) === "sfx"
                    ? "Voice Over"
                    : "Clone Speaker (True AI)"}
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
          {drawerTab === "clones" ? (
            clonedVoices.length === 0 ? (
              <div className="p-10 text-center text-sm text-zinc-500">
                No saved cloned voices yet. Upload or record an authorized speaker clip in Voice Studio → True Voice Clone.
              </div>
            ) : (
              <div className="p-4 space-y-2.5">
                {clonedVoices.map((cv) => (
                  <div
                    key={cv.id}
                    className="p-3.5 bg-white border border-zinc-200 rounded-lg flex items-center justify-between gap-3 hover:border-zinc-300"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-zinc-950 truncate">{cv.name}</div>
                      <div className="text-[11px] text-zinc-500 truncate tabular-nums">
                        {cv.languageHint.toUpperCase()} · {cv.speechDurationSec.toFixed(1)}s speech · {cv.snrDb} dB SNR
                      </div>
                      <div className="text-[10px] font-mono text-zinc-400 truncate mt-0.5">
                        {cv.sourceFileName} · {cv.preferredModel}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={async () => {
                          setDrawerError("");
                          const url = await getAudioDataUrl(cv.referenceAudioId);
                          if (!url) {
                            setDrawerError(`Reference audio for "${cv.name}" is missing from browser storage.`);
                            return;
                          }
                          setActiveAudioUrl(url);
                          setActiveTitle(`Reference: ${cv.name}`);
                          setActiveItem(null);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                      {onUseClonedVoice && (
                        <button
                          type="button"
                          onClick={() => {
                            onUseClonedVoice(cv);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 rounded-md transition-colors cursor-pointer"
                        >
                          <Mic className="w-3 h-3" />
                          Use Clone
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : items.length === 0 ? (
            <div className="p-10 text-center text-sm text-zinc-500">
              No saved audio assets yet. Upload an MP3, generate a cloned voiceover, or compose music to populate your library.
            </div>
          ) : (
            items.map((item) => {
              const trackRole = inferTrackRole(item);
              const roleText =
                trackRole === "music"
                  ? "Music Bed"
                  : trackRole === "music-mix"
                    ? "Music Mix Only"
                    : trackRole === "voice-music-master"
                      ? "Voice + Music Master"
                      : trackRole === "sfx"
                        ? "SFX"
                        : "Voice";
              return (
                <div key={item.id} className="p-5 hover:bg-zinc-50 transition-colors space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-zinc-950 truncate">{item.title}</span>
                        <span className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 shrink-0">
                          [{roleText}]
                        </span>
                      </div>
                      <div className="text-xs text-zinc-500 mt-0.5 truncate tabular-nums">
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
                      <Mic className="w-3 h-3" />
                      {item.kind === "music" ? "Voice Over" : "Clone Speaker (True AI)"}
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
