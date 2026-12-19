/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from "react";
import {
  inferTrackRole,
  type ClonedVoiceProfile,
  type GenerationDiagnostics,
  type LibraryItem,
  type LocalEngineConfig,
  type MixerSettings,
  type StudioTab,
} from "./types/studio";
import {
  deleteAudioDataUrl,
  getAudioDataUrl,
  loadClonedVoiceProfiles,
  loadDiagnosticsHistory,
  loadLibraryMetadata,
  loadLocalEngineConfig,
  saveAudioDataUrl,
  saveClonedVoiceProfiles,
  saveDiagnosticsHistory,
  saveLibraryMetadata,
  saveLocalEngineConfig,
} from "./utils/audioStorage";
import { Mp3UnderstandView } from "./components/Mp3UnderstandView";
import { VoiceStudioView, type SeedTrueClonePayload, type VoiceStudioTab } from "./components/VoiceStudioView";
import { MusicStudioView } from "./components/MusicStudioView";
import { MixerStudioView } from "./components/MixerStudioView";
import { SmartSearchView } from "./components/SmartSearchView";
import { LibraryDrawer } from "./components/LibraryDrawer";
import { OfflineIndicator } from "./components/OfflineIndicator";
import { PWAInstallButton } from "./components/PWAInstallButton";

const NAV_TABS: Array<{ id: StudioTab; label: string }> = [
  { id: "understand", label: "MP3 / MP4" },
  { id: "voice", label: "Voice Studio" },
  { id: "music", label: "Music Studio" },
  { id: "mixer", label: "Studio Mixer" },
  { id: "search", label: "Smart Match" },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<StudioTab>("voice");
  const [library, setLibrary] = useState<LibraryItem[]>(() => loadLibraryMetadata());
  const [clonedVoices, setClonedVoices] = useState<ClonedVoiceProfile[]>(() =>
    loadClonedVoiceProfiles()
  );
  const [localEngineConfig, setLocalEngineConfig] = useState<LocalEngineConfig>(() =>
    loadLocalEngineConfig()
  );
  const [diagnosticsHistory, setDiagnosticsHistory] = useState<GenerationDiagnostics[]>(() =>
    loadDiagnosticsHistory()
  );
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);

  const [musicSeedPrompt, setMusicSeedPrompt] = useState<string | undefined>(undefined);
  const [musicSeedBpm, setMusicSeedBpm] = useState<number | undefined>(undefined);
  const [musicAutoTrigger, setMusicAutoTrigger] = useState<number>(0);
  const [searchSeedAudio, setSearchSeedAudio] = useState<{
    item: LibraryItem;
    dataUrl: string;
  } | null>(null);
  const [seedTrueClone, setSeedTrueClone] = useState<SeedTrueClonePayload | null>(null);
  const [seedVoiceDirection, setSeedVoiceDirection] = useState<{
    style?: string;
    script?: string;
    pairedMusicTitle?: string;
    mode?: VoiceStudioTab;
    title?: string;
    libraryItemId?: string;
    transcriptHint?: string;
  } | null>(null);

  const [mixerSettings, setMixerSettings] = useState<MixerSettings>({
    voiceItemId: "",
    musicItemId: "",
    voiceGain: 1,
    musicGain: 0.45,
    duckingDb: -14,
    musicFadeInSec: 1.5,
    musicFadeOutSec: 2.5,
    musicOffsetSec: 0,
    loopMusic: true,
    voiceMastering: "raw",
  });

  useEffect(() => {
    saveLibraryMetadata(library);
  }, [library]);

  useEffect(() => {
    saveClonedVoiceProfiles(clonedVoices);
  }, [clonedVoices]);

  useEffect(() => {
    saveLocalEngineConfig(localEngineConfig);
  }, [localEngineConfig]);

  useEffect(() => {
    saveDiagnosticsHistory(diagnosticsHistory);
  }, [diagnosticsHistory]);

  const handleAddLibraryItem = async (item: LibraryItem, audioDataUrl?: string) => {
    if (audioDataUrl) {
      await saveAudioDataUrl(item.id, audioDataUrl);
    }
    setLibrary((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
  };

  const handleDeleteItem = async (id: string) => {
    await deleteAudioDataUrl(id);
    setLibrary((prev) => prev.filter((i) => i.id !== id));
    setMixerSettings((prev) => ({
      ...prev,
      voiceItemId: prev.voiceItemId === id ? "" : prev.voiceItemId,
      musicItemId: prev.musicItemId === id ? "" : prev.musicItemId,
    }));
  };

  const handleSaveClonedVoice = (profile: ClonedVoiceProfile) => {
    setClonedVoices((prev) => [profile, ...prev.filter((p) => p.id !== profile.id)]);
  };

  const handleDeleteClonedVoice = (id: string) => {
    setClonedVoices((prev) => prev.filter((p) => p.id !== id));
  };

  const handleRecordDiagnostic = (entry: GenerationDiagnostics) => {
    setDiagnosticsHistory((prev) => [entry, ...prev].slice(0, 40));
  };

  const handleSendToMusic = (prompt: string, bpm?: number, autoGenerate = true) => {
    setMusicSeedPrompt(prompt);
    setMusicSeedBpm(bpm);
    if (autoGenerate) {
      setMusicAutoTrigger((c) => c + 1);
    }
    setActiveTab("music");
  };

  const handleSendToMixerVoice = (itemId: string) => {
    setMixerSettings((prev) => ({ ...prev, voiceItemId: itemId }));
    setActiveTab("mixer");
  };

  const handleSendToMixerMusic = (itemId: string) => {
    setMixerSettings((prev) => ({ ...prev, musicItemId: itemId }));
    setActiveTab("mixer");
  };

  const handleLoadIntoMixer = (item: LibraryItem) => {
    const role = inferTrackRole(item);
    if (role === "music" || role === "music-mix" || role === "sfx") {
      handleSendToMixerMusic(item.id);
    } else {
      handleSendToMixerVoice(item.id);
    }
  };

  const handleSearchWithItem = (item: LibraryItem, audioDataUrl: string) => {
    setSearchSeedAudio({ item, dataUrl: audioDataUrl });
    setActiveTab("search");
  };

  const handleSendMediaToTrueClone = (media: {
    dataUrl: string;
    mimeType: string;
    fileName: string;
    sourceLibraryItemId?: string;
    transcriptHint?: string;
  }) => {
    setSeedVoiceDirection({ mode: "true-clone" });
    setSeedTrueClone({
      nonce: Date.now(),
      action: "load-library-audio",
      libraryItemId: media.sourceLibraryItemId,
      dataUrl: media.dataUrl,
      fileName: media.fileName,
      mimeType: media.mimeType || "audio/wav",
      transcriptHint: media.transcriptHint,
    });
    setActiveTab("voice");
  };

  const handleUseClonedVoice = (cv: ClonedVoiceProfile) => {
    setSeedVoiceDirection({ mode: "true-clone" });
    setSeedTrueClone({
      nonce: Date.now(),
      action: "load-cloned-profile",
      clonedVoiceId: cv.id,
    });
    setActiveTab("voice");
  };

  const handleUseItemInVoiceStudio = async (
    item: LibraryItem,
    audioDataUrlOverride?: string
  ) => {
    // If user selected a BG music or music-mix track, pre-pair it on Mixer Track 02 and open Voice Studio
    const itemRole = inferTrackRole(item);
    if (itemRole === "music" || itemRole === "music-mix" || itemRole === "sfx") {
      if (item.hasAudio) {
        setMixerSettings((prev) => ({ ...prev, musicItemId: item.id }));
      }
      setSeedVoiceDirection({
        style: item.mood || item.subtitle || item.promptOrTranscript,
        pairedMusicTitle: item.hasAudio ? item.title : undefined,
        title: item.title,
        libraryItemId: item.hasAudio ? item.id : undefined,
        mode: "true-clone",
      });
      setActiveTab("voice");
      return;
    }

    // Check if item is linked to a genuine reference-conditioned ClonedVoiceProfile
    if (item.clonedVoiceId && clonedVoices.some((cv) => cv.id === item.clonedVoiceId)) {
      setSeedVoiceDirection({ mode: "true-clone" });
      setSeedTrueClone({
        nonce: Date.now(),
        action: "load-cloned-profile",
        clonedVoiceId: item.clonedVoiceId,
      });
      setActiveTab("voice");
      return;
    }

    // Resolve actual reference audio bytes — NEVER substitute preset/catalog voices
    const resolvedUrl =
      audioDataUrlOverride || (item.hasAudio ? await getAudioDataUrl(item.id) : null);

    if (resolvedUrl) {
      setSeedVoiceDirection({ mode: "true-clone" });
      setSeedTrueClone({
        nonce: Date.now(),
        action: "load-library-audio",
        libraryItemId: item.id,
        dataUrl: resolvedUrl,
        fileName: item.title,
        mimeType: item.mimeType || "audio/wav",
        transcriptHint: item.promptOrTranscript,
      });
      setActiveTab("voice");
      return;
    }

    // Missing audio bytes -> explicit True Voice Clone error (never preset fallback)
    setSeedVoiceDirection({ mode: "true-clone" });
    setSeedTrueClone({
      nonce: Date.now(),
      action: "load-library-audio",
      libraryItemId: item.id,
      fileName: item.title,
      mimeType: item.mimeType || "audio/wav",
      transcriptHint: item.promptOrTranscript,
      missingAudioError: `Actual reference audio bytes for "${item.title}" are unavailable in browser storage. Upload the original MP3/WAV to clone its real speaker identity (True Voice Clone never substitutes preset voices).`,
    });
    setActiveTab("voice");
  };

  const handleCacheEmbeddings = (computed: Record<string, number[]>) => {
    setLibrary((prev) =>
      prev.map((item) =>
        computed[item.id] ? { ...item, embedding: computed[item.id] } : item
      )
    );
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#FAFAFA] text-[#09090B]">
      {/* Strict 3-Zone Top Bar */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-xs border-b border-zinc-200">
        <div className="max-w-[1280px] mx-auto px-6 h-16 flex items-center justify-between gap-6">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab("voice");
            }}
            className="font-display text-lg font-bold tracking-tight text-zinc-950 whitespace-nowrap shrink-0"
          >
            Sonance
          </a>

          <nav
            aria-label="Studio sections"
            className="hidden md:flex items-center gap-6 overflow-x-auto"
          >
            {NAV_TABS.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`py-5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? "border-zinc-950 text-zinc-950"
                      : "border-transparent text-zinc-500 hover:text-zinc-950"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <OfflineIndicator />
            <PWAInstallButton />
            <button
              type="button"
              onClick={() => setIsLibraryOpen(true)}
              className="px-4 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
            >
              Library ({library.length})
            </button>
          </div>
        </div>

        {/* Mobile Nav Row */}
        <nav
          aria-label="Studio sections mobile"
          className="md:hidden border-t border-zinc-100 px-4 flex items-center gap-4 overflow-x-auto"
        >
          {NAV_TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? "border-zinc-950 text-zinc-950"
                    : "border-transparent text-zinc-500 hover:text-zinc-950"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="flex-1 max-w-[1280px] w-full mx-auto px-6 py-8 md:py-10">
        {activeTab === "understand" && (
          <Mp3UnderstandView
            onAddLibraryItem={handleAddLibraryItem}
            onSendToMusic={handleSendToMusic}
            onSendToMixerVoice={handleSendToMixerVoice}
            onSearchWithItem={handleSearchWithItem}
            onSendToTrueVoiceClone={handleSendMediaToTrueClone}
          />
        )}

        {activeTab === "voice" && (
          <VoiceStudioView
            library={library}
            clonedVoices={clonedVoices}
            localEngineConfig={localEngineConfig}
            diagnosticsHistory={diagnosticsHistory}
            seedTrueClone={seedTrueClone}
            seedVoiceDirection={seedVoiceDirection}
            onClearSeedTrueClone={() => setSeedTrueClone(null)}
            onClearSeedDirection={() => setSeedVoiceDirection(null)}
            onSaveClonedVoice={handleSaveClonedVoice}
            onDeleteClonedVoice={handleDeleteClonedVoice}
            onUpdateLocalEngineConfig={setLocalEngineConfig}
            onRecordDiagnostic={handleRecordDiagnostic}
            onClearDiagnostics={() => setDiagnosticsHistory([])}
            onAddLibraryItem={handleAddLibraryItem}
            onSendToMusic={handleSendToMusic}
            onSendToMixerVoice={handleSendToMixerVoice}
          />
        )}

        {activeTab === "music" && (
          <MusicStudioView
            initialPrompt={musicSeedPrompt}
            initialBpm={musicSeedBpm}
            autoGenerateTrigger={musicAutoTrigger}
            library={library}
            clonedVoices={clonedVoices}
            localEngineConfig={localEngineConfig}
            onAddLibraryItem={handleAddLibraryItem}
            onSendToMixerMusic={handleSendToMixerMusic}
            onSendToMixerPair={(voiceId, musicId) => {
              setMixerSettings((prev) => ({
                ...prev,
                voiceItemId: voiceId,
                musicItemId: musicId,
              }));
              setActiveTab("mixer");
            }}
            onSearchWithItem={handleSearchWithItem}
            onUseInVoiceStudio={handleUseItemInVoiceStudio}
            onOpenTrueVoiceClone={() => {
              setSeedVoiceDirection({ mode: "true-clone" });
              setActiveTab("voice");
            }}
          />
        )}

        {activeTab === "mixer" && (
          <MixerStudioView
            library={library}
            settings={mixerSettings}
            onUpdateSettings={setMixerSettings}
            onAddLibraryItem={handleAddLibraryItem}
            onUseInVoiceStudio={handleUseItemInVoiceStudio}
            onSendToMusic={handleSendToMusic}
            onSearchWithItem={handleSearchWithItem}
          />
        )}

        {activeTab === "search" && (
          <SmartSearchView
            library={library}
            clonedVoices={clonedVoices}
            preselectedAudioItem={searchSeedAudio}
            onCacheEmbeddings={handleCacheEmbeddings}
            onUseBlueprintPrompt={handleSendToMusic}
            onLoadIntoMixer={handleLoadIntoMixer}
            onUseInVoiceStudio={handleUseItemInVoiceStudio}
            onUseClonedVoice={handleUseClonedVoice}
          />
        )}
      </main>

      <LibraryDrawer
        isOpen={isLibraryOpen}
        items={library}
        clonedVoices={clonedVoices}
        onClose={() => setIsLibraryOpen(false)}
        onDeleteItem={handleDeleteItem}
        onLoadIntoMixer={handleLoadIntoMixer}
        onSearchSimilar={handleSearchWithItem}
        onUseInVoiceStudio={handleUseItemInVoiceStudio}
        onUseClonedVoice={handleUseClonedVoice}
        onSendToMusic={handleSendToMusic}
      />
    </div>
  );
}
