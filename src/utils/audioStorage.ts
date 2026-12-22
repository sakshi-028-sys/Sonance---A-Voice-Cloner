import type { LibraryItem, VoiceStyleProfile } from "../types/studio";

const DB_NAME = "sonance_studio_db";
const STORE_NAME = "audio_blobs";
const LIBRARY_META_KEY = "sonance_studio_library_v1";
const VOICE_PROFILES_KEY = "sonance_studio_voice_profiles_v1";
const DELETED_VOICE_PROFILES_KEY = "sonance_studio_deleted_voice_profiles_v1";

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
    // Strip heavy embedding vectors before ever dropping user voice items or snapshots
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
