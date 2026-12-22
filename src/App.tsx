/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from "react";
import {
  HINGLISH_REEL_PRESETS,
  type LibraryItem,
  type MixerSettings,
  type StudioTab,
  type VoiceStyleProfile,
} from "./types/studio";
import {
  deleteAudioDataUrl,
  getAudioDataUrl,
  loadDeletedVoiceProfiles,
  loadLibraryMetadata,
  loadVoiceProfiles,
  saveAudioDataUrl,
  saveDeletedVoiceProfiles,
  saveLibraryMetadata,
  saveVoiceProfiles,
  stripDataUrlPrefix,
} from "./utils/audioStorage";
import { Mp3UnderstandView } from "./components/Mp3UnderstandView";
import { VoiceStudioView } from "./components/VoiceStudioView";
import { MusicStudioView } from "./components/MusicStudioView";
import { MixerStudioView } from "./components/MixerStudioView";
import { SmartSearchView } from "./components/SmartSearchView";
import { LibraryDrawer } from "./components/LibraryDrawer";

const NAV_TABS: Array<{ id: StudioTab; label: string }> = [
  { id: "understand", label: "MP3 / MP4" },
  { id: "voice", label: "Voice Studio" },
  { id: "music", label: "Music Studio" },
  { id: "mixer", label: "Studio Mixer" },
  { id: "search", label: "Smart Match" },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<StudioTab>("understand");
  const [library, setLibrary] = useState<LibraryItem[]>(() => loadLibraryMetadata());
  const [voiceProfiles, setVoiceProfiles] = useState<VoiceStyleProfile[]>(() =>
    loadVoiceProfiles()
  );
  const [deletedVoiceProfiles, setDeletedVoiceProfiles] = useState<VoiceStyleProfile[]>(() =>
    loadDeletedVoiceProfiles()
  );
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);

  const [musicSeedPrompt, setMusicSeedPrompt] = useState<string | undefined>(undefined);
  const [musicSeedBpm, setMusicSeedBpm] = useState<number | undefined>(undefined);
  const [musicAutoTrigger, setMusicAutoTrigger] = useState<number>(0);
  const [searchSeedAudio, setSearchSeedAudio] = useState<{
    item: LibraryItem;
    dataUrl: string;
  } | null>(null);
  const [seedStyleMedia, setSeedStyleMedia] = useState<{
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
  } | null>(null);
  const [seedVoiceDirection, setSeedVoiceDirection] = useState<{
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
    saveVoiceProfiles(voiceProfiles);
  }, [voiceProfiles]);

  useEffect(() => {
    saveDeletedVoiceProfiles(deletedVoiceProfiles);
  }, [deletedVoiceProfiles]);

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

  const handleSaveVoiceProfile = (profile: VoiceStyleProfile) => {
    setVoiceProfiles((prev) => [
      profile,
      ...prev.filter((p) => p.id !== profile.id),
    ]);
    setDeletedVoiceProfiles((prev) => prev.filter((p) => p.id !== profile.id));
  };

  const handleDeleteVoiceProfile = (id: string) => {
    const target = voiceProfiles.find((p) => p.id === id);
    if (target) {
      setDeletedVoiceProfiles((prev) => [
        target,
        ...prev.filter((p) => p.id !== id),
      ]);
    }
    setVoiceProfiles((prev) => prev.filter((p) => p.id !== id));
  };

  const handleRestoreVoiceProfile = (profile: VoiceStyleProfile) => {
    setDeletedVoiceProfiles((prev) => prev.filter((p) => p.id !== profile.id));
    setVoiceProfiles((prev) => [profile, ...prev.filter((p) => p.id !== profile.id)]);
  };

  const handleUseToneInVoiceStudio = (profile: VoiceStyleProfile, libraryItemId?: string) => {
    if (!profile.isBuiltInPreset && !voiceProfiles.some((p) => p.id === profile.id)) {
      handleRestoreVoiceProfile(profile);
    }
    setSeedVoiceDirection({
      profileId: profile.id,
      profileSnapshot: profile,
      preferredVoiceName: profile.closestPrebuiltVoice,
      title: profile.name,
      style: profile.toneSummary,
      libraryItemId,
      transcriptHint: profile.referenceTranscript,
      mode: "style-clone",
    });
    setActiveTab("voice");
  };

  const handleAttachProfileToLibraryItem = (itemId: string, profile: VoiceStyleProfile) => {
    setLibrary((prev) =>
      prev.map((item) =>
        item.id === itemId
          ? {
              ...item,
              voiceProfileId: profile.id,
              voiceName: profile.closestPrebuiltVoice,
              voiceProfileSnapshot: profile,
            }
          : item
      )
    );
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
    if (item.kind === "music") {
      handleSendToMixerMusic(item.id);
    } else {
      handleSendToMixerVoice(item.id);
    }
  };

  const handleSearchWithItem = (item: LibraryItem, audioDataUrl: string) => {
    setSearchSeedAudio({ item, dataUrl: audioDataUrl });
    setActiveTab("search");
  };

  const handleSendToVoiceStyleClone = (media: {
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
  }) => {
    setSeedStyleMedia(media);
    setActiveTab("voice");
  };

  const handleUseItemInVoiceStudio = async (
    item: LibraryItem,
    audioDataUrlOverride?: string
  ) => {
    // If user selected a BG music track, pre-pair it on Mixer Track 02 and open Voice Studio ready to voice over it
    if (item.kind === "music") {
      if (item.hasAudio) {
        setMixerSettings((prev) => ({ ...prev, musicItemId: item.id }));
      }
      setSeedVoiceDirection({
        style: item.mood || item.subtitle || item.promptOrTranscript,
        pairedMusicTitle: item.hasAudio ? item.title : undefined,
        title: item.title,
        libraryItemId: item.hasAudio ? item.id : undefined,
        mode: "style-clone",
      });
      setActiveTab("voice");
      return;
    }

    // Check if this Library / Smart Match item carries a saved snapshot or recoverable profile ID
    const knownProfile =
      voiceProfiles.find((p) => p.id === item.voiceProfileId) ||
      HINGLISH_REEL_PRESETS.find((p) => p.id === item.voiceProfileId) ||
      deletedVoiceProfiles.find((p) => p.id === item.voiceProfileId) ||
      item.voiceProfileSnapshot ||
      null;

    if (knownProfile) {
      if (!knownProfile.isBuiltInPreset && !voiceProfiles.some((p) => p.id === knownProfile.id)) {
        handleRestoreVoiceProfile(knownProfile);
      }
      setSeedVoiceDirection({
        profileId: knownProfile.id,
        profileSnapshot: knownProfile,
        preferredVoiceName: item.voiceName || knownProfile.closestPrebuiltVoice,
        title: item.title,
        style: item.mood || item.subtitle || item.promptOrTranscript,
        libraryItemId: item.hasAudio ? item.id : undefined,
        transcriptHint: item.promptOrTranscript,
        mode: "style-clone",
      });
      setActiveTab("voice");
      return;
    }

    const resolvedUrl =
      audioDataUrlOverride || (item.hasAudio ? await getAudioDataUrl(item.id) : null);

    if (resolvedUrl) {
      const { base64, mimeType } = stripDataUrlPrefix(resolvedUrl);
      if (item.hasAudio) {
        setSeedVoiceDirection({
          libraryItemId: item.id,
          mode: "style-clone",
        });
      }
      handleSendToVoiceStyleClone({
        base64,
        dataUrl: resolvedUrl,
        mimeType: item.mimeType || mimeType || "audio/wav",
        fileName: item.title,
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
      return;
    }

    // Fallback when item has no IndexedDB audio bytes or snapshot
    setSeedVoiceDirection({
      profileId: item.voiceProfileId,
      title: item.title,
      preferredVoiceName: item.voiceName,
      style: item.mood || item.subtitle || item.promptOrTranscript,
      libraryItemId: item.hasAudio ? item.id : undefined,
      transcriptHint: item.promptOrTranscript,
      mode: "style-clone",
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
        <div className="max-w-[1280px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab("understand");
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

          <button
            type="button"
            onClick={() => setIsLibraryOpen(true)}
            className="px-4 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
          >
            Library ({library.length})
          </button>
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
            onSendToVoiceStyleClone={handleSendToVoiceStyleClone}
          />
        )}

        {activeTab === "voice" && (
          <VoiceStudioView
            library={library}
            voiceProfiles={voiceProfiles}
            deletedVoiceProfiles={deletedVoiceProfiles}
            seedStyleMedia={seedStyleMedia}
            seedVoiceDirection={seedVoiceDirection}
            onClearSeedMedia={() => setSeedStyleMedia(null)}
            onClearSeedDirection={() => setSeedVoiceDirection(null)}
            onSaveVoiceProfile={handleSaveVoiceProfile}
            onDeleteVoiceProfile={handleDeleteVoiceProfile}
            onRestoreVoiceProfile={handleRestoreVoiceProfile}
            onAttachProfileToLibraryItem={handleAttachProfileToLibraryItem}
            onAddLibraryItem={handleAddLibraryItem}
            onSendToMusic={handleSendToMusic}
            onSendToMixerVoice={handleSendToMixerVoice}
            onSearchWithItem={handleSearchWithItem}
          />
        )}

        {activeTab === "music" && (
          <MusicStudioView
            initialPrompt={musicSeedPrompt}
            initialBpm={musicSeedBpm}
            autoGenerateTrigger={musicAutoTrigger}
            library={library}
            voiceProfiles={voiceProfiles}
            onSaveVoiceProfile={handleSaveVoiceProfile}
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
            voiceProfiles={voiceProfiles}
            deletedVoiceProfiles={deletedVoiceProfiles}
            preselectedAudioItem={searchSeedAudio}
            onCacheEmbeddings={handleCacheEmbeddings}
            onUseBlueprintPrompt={handleSendToMusic}
            onLoadIntoMixer={handleLoadIntoMixer}
            onUseInVoiceStudio={handleUseItemInVoiceStudio}
            onUseToneInVoiceStudio={handleUseToneInVoiceStudio}
          />
        )}
      </main>

      <LibraryDrawer
        isOpen={isLibraryOpen}
        items={library}
        voiceProfiles={voiceProfiles}
        deletedVoiceProfiles={deletedVoiceProfiles}
        onClose={() => setIsLibraryOpen(false)}
        onDeleteItem={handleDeleteItem}
        onLoadIntoMixer={handleLoadIntoMixer}
        onSearchSimilar={handleSearchWithItem}
        onUseInVoiceStudio={handleUseItemInVoiceStudio}
        onUseToneInVoiceStudio={handleUseToneInVoiceStudio}
        onRestoreVoiceProfile={handleRestoreVoiceProfile}
        onSendToMusic={handleSendToMusic}
      />
    </div>
  );
}
