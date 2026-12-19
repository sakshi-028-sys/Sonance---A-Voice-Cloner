import type {
  ClonedVoiceProfile,
  GenerationDiagnostics,
  LibraryItem,
  LocalEngineConfig,
  PronunciationEntry,
  VoiceStyleProfile,
} from "../types/studio";

const DB_NAME = "sonance_studio_db";
const STORE_NAME = "audio_blobs";
const LIBRARY_META_KEY = "sonance_studio_library_v1";
const VOICE_PROFILES_KEY = "sonance_studio_voice_profiles_v1";
const DELETED_VOICE_PROFILES_KEY = "sonance_studio_deleted_voice_profiles_v1";
const CLONED_VOICES_KEY = "sonance_studio_cloned_voices_v1";
const PRONUNCIATION_DICT_KEY = "sonance_studio_pronunciation_v1";
const LOCAL_ENGINE_CONFIG_KEY = "sonance_studio_local_engine_config_v1";
const DIAGNOSTICS_HISTORY_KEY = "sonance_studio_diagnostics_v1";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveAudioDataUrl(id: string, dataUrl: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(dataUrl, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAudioDataUrl(id: string): Promise<string | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve((req.result as string | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAudioDataUrl(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function loadLibraryMetadata(): LibraryItem[] {
  try {
    const raw = localStorage.getItem(LIBRARY_META_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLibraryMetadata(items: LibraryItem[]): void {
  try {
    localStorage.setItem(LIBRARY_META_KEY, JSON.stringify(items));
  } catch (err) {
    try {
      const compact = items.map((item, idx) =>
        idx >= 12 && item.embedding?.length ? { ...item, embedding: [] } : item
      );
      localStorage.setItem(LIBRARY_META_KEY, JSON.stringify(compact));
    } catch {
      try {
        const minimal = items.map(({ embedding: _emb, coverImage: _cov, ...rest }) => rest);
        localStorage.setItem(LIBRARY_META_KEY, JSON.stringify(minimal));
      } catch {
        console.warn("Could not persist library metadata:", err);
      }
    }
  }
}

function normalizeLoadedProfiles(rawList: unknown): VoiceStyleProfile[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.map((p: VoiceStyleProfile) => ({
    ...p,
    gender:
      p.gender ||
      (p.closestPrebuiltVoice === "Kore" ||
      p.closestPrebuiltVoice === "Zephyr" ||
      p.closestPrebuiltVoice === "Aoede" ||
      /female|woman|queen/i.test(`${p.name} ${p.accentAndTimbre || ""}`)
        ? "Female"
        : "Male"),
  }));
}

export function loadVoiceProfiles(): VoiceStyleProfile[] {
  try {
    const raw = localStorage.getItem(VOICE_PROFILES_KEY);
    if (!raw) return [];
    return normalizeLoadedProfiles(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveVoiceProfiles(profiles: VoiceStyleProfile[]): void {
  try {
    localStorage.setItem(VOICE_PROFILES_KEY, JSON.stringify(profiles));
  } catch (err) {
    try {
      const trimmed = profiles.slice(0, 80).map(({ voiceCandidates: _c, ...rest }) => rest);
      localStorage.setItem(VOICE_PROFILES_KEY, JSON.stringify(trimmed));
    } catch {
      console.warn("Could not persist voice profiles:", err);
    }
  }
}

export function loadDeletedVoiceProfiles(): VoiceStyleProfile[] {
  try {
    const raw = localStorage.getItem(DELETED_VOICE_PROFILES_KEY);
    if (!raw) return [];
    return normalizeLoadedProfiles(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveDeletedVoiceProfiles(profiles: VoiceStyleProfile[]): void {
  try {
    localStorage.setItem(DELETED_VOICE_PROFILES_KEY, JSON.stringify(profiles.slice(0, 50)));
  } catch (err) {
    console.warn("Could not persist deleted voice profiles:", err);
  }
}

export function loadClonedVoiceProfiles(): ClonedVoiceProfile[] {
  try {
    const raw = localStorage.getItem(CLONED_VOICES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as ClonedVoiceProfile[]).map((cv) => ({
      ...cv,
      modelVersion: cv.modelVersion || `${cv.preferredModel || "browser-chatterbox-multilingual"}@v1`,
      generationHistory: Array.isArray(cv.generationHistory) ? cv.generationHistory : [],
      pronunciationEntries: Array.isArray(cv.pronunciationEntries) ? cv.pronunciationEntries : [],
    }));
  } catch {
    return [];
  }
}

export function saveClonedVoiceProfiles(profiles: ClonedVoiceProfile[]): void {
  try {
    const capped = profiles.map((p) => ({
      ...p,
      generationHistory: Array.isArray(p.generationHistory) ? p.generationHistory.slice(0, 25) : [],
    }));
    localStorage.setItem(CLONED_VOICES_KEY, JSON.stringify(capped));
  } catch (err) {
    console.warn("Could not persist cloned voice profiles:", err);
  }
}

export const DEFAULT_PRONUNCIATION_DICTIONARY: PronunciationEntry[] = [
  { id: "pron-1", term: "Sonance", spokenForm: "So-nance", category: "brand" },
  { id: "pron-2", term: "AI4Bharat", spokenForm: "A I Four Bharat", category: "brand" },
  { id: "pron-3", term: "RuPay", spokenForm: "Roo-pay", category: "brand" },
  { id: "pron-4", term: "UPI", spokenForm: "U P I", category: "term" },
];

export function loadPronunciationDictionary(): PronunciationEntry[] {
  try {
    const raw = localStorage.getItem(PRONUNCIATION_DICT_KEY);
    if (!raw) return DEFAULT_PRONUNCIATION_DICTIONARY;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PronunciationEntry[]) : DEFAULT_PRONUNCIATION_DICTIONARY;
  } catch {
    return DEFAULT_PRONUNCIATION_DICTIONARY;
  }
}

export function savePronunciationDictionary(entries: PronunciationEntry[]): void {
  try {
    localStorage.setItem(PRONUNCIATION_DICT_KEY, JSON.stringify(entries));
  } catch {
    // ignore storage errors
  }
}

export const DEFAULT_LOCAL_ENGINE_CONFIG: LocalEngineConfig = {
  executionRuntime: "browser-native",
  backendUrl: "",
  preferredModel: "browser-chatterbox-multilingual",
  targetSampleRate: 24000,
  lufsTarget: -16,
  noiseReduceOutput: false,
  exaggeration: 0.5,
  cfgWeight: 0.5,
};

export function loadLocalEngineConfig(): LocalEngineConfig {
  try {
    const raw = localStorage.getItem(LOCAL_ENGINE_CONFIG_KEY);
    if (!raw) return DEFAULT_LOCAL_ENGINE_CONFIG;
    const parsed = JSON.parse(raw) as Partial<LocalEngineConfig>;
    return {
      ...DEFAULT_LOCAL_ENGINE_CONFIG,
      ...parsed,
      executionRuntime: parsed.executionRuntime || "browser-native",
    };
  } catch {
    return DEFAULT_LOCAL_ENGINE_CONFIG;
  }
}

export function saveLocalEngineConfig(config: LocalEngineConfig): void {
  try {
    // Persist engine config without leaking authToken across sessions by default if desired;
    // store metadata cleanly while stripping accidental blank whitespace.
    const sanitized: LocalEngineConfig = {
      ...config,
      backendUrl: config.backendUrl.trim(),
    };
    localStorage.setItem(LOCAL_ENGINE_CONFIG_KEY, JSON.stringify(sanitized));
  } catch {
    // ignore storage errors
  }
}

export function loadDiagnosticsHistory(): GenerationDiagnostics[] {
  try {
    const raw = localStorage.getItem(DIAGNOSTICS_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as GenerationDiagnostics[]) : [];
  } catch {
    return [];
  }
}

export function saveDiagnosticsHistory(history: GenerationDiagnostics[]): void {
  try {
    localStorage.setItem(DIAGNOSTICS_HISTORY_KEY, JSON.stringify(history.slice(0, 40)));
  } catch {
    // ignore storage errors
  }
}

export function fileToBase64(file: File | Blob): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const commaIdx = dataUrl.indexOf(",");
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
      resolve({ base64, dataUrl });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function stripDataUrlPrefix(dataUrl: string): { base64: string; mimeType: string } {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    return { mimeType: match[1], base64: match[2] };
  }
  return { mimeType: "audio/mpeg", base64: dataUrl };
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}
