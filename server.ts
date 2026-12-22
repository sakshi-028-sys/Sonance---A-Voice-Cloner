import express from "express";
import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";
import {
  GoogleGenAI,
  Modality,
  ThinkingLevel,
  Type,
  type LiveServerMessage,
} from "@google/genai";

dotenv.config();

function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.NETLIFY ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.LAMBDA_TASK_ROOT ||
      (globalThis as { __SONANCE_SERVERLESS__?: boolean }).__SONANCE_SERVERLESS__
  );
}

function getResolvedDirname(): string {
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  try {
    if (typeof import.meta !== "undefined" && import.meta.url) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // ignore in non-ESM runtimes
  }
  return process.cwd();
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), Math.max(1000, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

function getAiClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function getTtsAiClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function getLiveAiClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function normalizeVector(vec: number[]): number[] {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

function averageVectors(vectors: number[][]): number[] {
  if (vectors.length === 0) return [];
  const dim = vectors[0].length;
  const sum = new Array<number>(dim).fill(0);
  for (const raw of vectors) {
    const vec = normalizeVector(raw);
    for (let i = 0; i < dim; i++) {
      sum[i] += vec[i] || 0;
    }
  }
  return normalizeVector(sum);
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

function isRateLimitError(err: unknown): boolean {
  const anyErr = err as { status?: number; message?: string; error?: { code?: number; message?: string; status?: string } };
  const rawMessage = (anyErr?.error?.message || anyErr?.message || "").toLowerCase();
  const statusCode = anyErr?.status || anyErr?.error?.code || 0;
  return (
    statusCode === 429 ||
    statusCode === 503 ||
    rawMessage.includes("429") ||
    rawMessage.includes("resource_exhausted") ||
    rawMessage.includes("rate limit") ||
    rawMessage.includes("quota") ||
    rawMessage.includes("too many requests") ||
    rawMessage.includes("overloaded")
  );
}

function extractRetryDelayMs(err: unknown): number | null {
  const anyErr = err as { message?: string; error?: { message?: string } };
  const msg = anyErr?.error?.message || anyErr?.message || "";
  const match = msg.match(/retry(?:\s+in|\s+after)?\s+(\d+(?:\.\d+)?)\s*s/i);
  if (match) {
    const secs = Number(match[1]);
    if (!Number.isNaN(secs) && secs > 0 && secs <= 8) {
      return Math.ceil(secs * 1000) + 250;
    }
  }
  return null;
}

function isDailyQuotaError(err: unknown): boolean {
  const anyErr = err as { message?: string; error?: { message?: string } };
  const msg = (anyErr?.error?.message || anyErr?.message || "").toLowerCase();
  if (msg.includes("requestsperday") || msg.includes("perday")) return true;
  const match = msg.match(/retry(?:\s+in|\s+after)?\s+(\d+(?:\.\d+)?)\s*s/i);
  if (match && Number(match[1]) > 20) return true;
  return false;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Remembers daily/RPM quota exhaustion so subsequent requests bypass slow retries and rotate engines immediately
let flashTtsCooldownUntil = 0;
let liteTtsCooldownUntil = 0;
let liveTtsCooldownUntil = 0;
let hydrogenCooldownUntil = 0;

interface CatalogVoice {
  id: string;
  displayName: string;
  gender: "Male" | "Female";
  languageCode: string;
  accent: string;
  pitch: "low" | "medium" | "high";
  persona: string;
  description: string;
}

const FALLBACK_CATALOG_VOICES: CatalogVoice[] = [
  { id: "en-in-commercial-1", displayName: "Desi Creator Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "23-year-old Influencer from India. Speaks Hinglish. Tone is enthusiastic, engaging, and fun." },
  { id: "en-in-commercial-7", displayName: "Smart Explainer Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "26-year-old Influencer from India. Speaks Hinglish. Tone is objective, direct, and helpful." },
  { id: "en-in-commercial-6", displayName: "Warm Buddy Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "low", persona: "Influencer", description: "26-year-old Influencer from India. Speaks Hinglish. Voice is warm and engaging." },
  { id: "en-in-assistant-9", displayName: "Youthful Dost Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Companion & Peer", description: "23-year-old Sibling from India. Speaks Hinglish. Tone is peer-to-peer and curious." },
  { id: "hi-in-podcaster-8", displayName: "Delhi Radio Host (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Delhi Hindi/Urdu", pitch: "medium", persona: "Radio Host", description: "42-year-old Radio Host from Delhi, India. Tone is enthusiastic, engaging, and fun." },
  { id: "hi-in-tutor-5", displayName: "Witty Storyteller Male (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Hindi", pitch: "low", persona: "Storyteller", description: "35-year-old Writing Tutor from India. Voice is resonant and witty." },
  { id: "en-in-commercial-2", displayName: "Desi Youth Creator Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "24-year-old Influencer from India. Speaks Hinglish. Voice is bright, breezy, and youthful." },
  { id: "en-in-commercial-3", displayName: "Confident Creator Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "22-year-old Influencer from India. Speaks Hinglish. Sounds confident and clear." },
  { id: "en-in-commercial-11", displayName: "Expressive Creator Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "high", persona: "Influencer", description: "27-year-old Influencer from India. Speaks Hinglish. Voice is warm and engaging." },
  { id: "en-in-assistant-8", displayName: "Crisp Buddy Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "high", persona: "Companion & Peer", description: "31-year-old Sibling from India. Speaks Hinglish. Voice is crisp and eager." },
  { id: "hi-in-podcaster-4", displayName: "Energetic Host Female (hi-IN)", gender: "Female", languageCode: "hi-IN", accent: "Haryanvi Hindi", pitch: "medium", persona: "Radio Host", description: "25-year-old Radio Host from India. Voice is warm and engaging." },
  { id: "Puck", displayName: "Puck (Studio Tenor)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "high", persona: "Creator", description: "Bright, energetic tenor with fast playful punch." },
  { id: "Fenrir", displayName: "Fenrir (Studio Mid-Low)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Storyteller", description: "Textured, commanding mid-low storyteller." },
  { id: "Charon", displayName: "Charon (Studio Baritone)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "low", persona: "Anchor", description: "Deep, open-throat baritone with sustained chest power." },
  { id: "Kore", displayName: "Kore (Studio Alto)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Host", description: "Warm, ultra-clear alto with articulate diction." },
  { id: "Zephyr", displayName: "Zephyr (Studio Bright)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "high", persona: "Creator", description: "Bright, playful conversational voice." },
];

let cachedVoiceRegistry: CatalogVoice[] | null = null;
let voiceRegistryFetchedAt = 0;

async function getVoiceRegistry(): Promise<CatalogVoice[]> {
  if (cachedVoiceRegistry && Date.now() - voiceRegistryFetchedAt < 30 * 60 * 1000) {
    return cachedVoiceRegistry;
  }
  try {
    const collected: CatalogVoice[] = [];
    const seen = new Set<string>();
    let token: string | undefined = undefined;
    for (let page = 0; page < 4; page++) {
      const resp = await getLiveAiClient().voices.list({
        type: ["prebuilt"],
        language_code: ["en-IN", "hi-IN", "en-US", "en-GB"],
        page_size: 200,
        page_token: token,
      });
      for (const v of resp.voices || []) {
        if (!v.id || seen.has(v.id)) continue;
        const g = (v.gender || "").toLowerCase();
        if (g !== "male" && g !== "female") continue;
        seen.add(v.id);
        const pitchRaw = (v.pitch || "medium").toLowerCase();
        const pitch: "low" | "medium" | "high" =
          pitchRaw === "low" ? "low" : pitchRaw === "high" ? "high" : "medium";
        collected.push({
          id: v.id,
          displayName: v.display_name || v.id,
          gender: g === "female" ? "Female" : "Male",
          languageCode: v.language_code || "en-US",
          accent: v.accent || v.language_code || "Studio",
          pitch,
          persona: v.persona || "Creator",
          description: v.description || "",
        });
      }
      token = resp.next_page_token;
      if (!token) break;
    }
    for (const fb of FALLBACK_CATALOG_VOICES) {
      if (!seen.has(fb.id)) {
        seen.add(fb.id);
        collected.push(fb);
      }
    }
    if (collected.length > 0) {
      cachedVoiceRegistry = collected;
      voiceRegistryFetchedAt = Date.now();
      return collected;
    }
  } catch (err) {
    console.warn("Could not fetch live voices.list, using fallback registry:", err instanceof Error ? err.message : err);
  }
  return FALLBACK_CATALOG_VOICES;
}

function matchVoiceCandidates(
  registry: CatalogVoice[],
  criteria: {
    gender: "Male" | "Female";
    languageCode?: string;
    pitchCategory?: string;
    estimatedPitchHz?: number;
    vocalAgeRange?: string;
    toneKeywords?: string;
    preferredVoiceId?: string;
  }
) {
  const targetLang = (criteria.languageCode || "en-IN").toLowerCase();
  const targetPitch: "low" | "medium" | "high" =
    criteria.pitchCategory === "low" || criteria.pitchCategory === "high" || criteria.pitchCategory === "medium"
      ? criteria.pitchCategory
      : criteria.estimatedPitchHz
        ? criteria.gender === "Female"
          ? criteria.estimatedPitchHz >= 215
            ? "high"
            : criteria.estimatedPitchHz <= 178
              ? "low"
              : "medium"
          : criteria.estimatedPitchHz >= 148
            ? "high"
            : criteria.estimatedPitchHz <= 115
              ? "low"
              : "medium"
        : "medium";

  const kwTokens = (criteria.toneKeywords || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

  const ageMatch = (criteria.vocalAgeRange || "").match(/\d{2}/);
  const targetAge = ageMatch ? Number(ageMatch[0]) : 26;

  const sameGender = registry.filter((v) => v.gender === criteria.gender);
  const pool = sameGender.length > 0 ? sameGender : registry;

  const scored = pool.map((v) => {
    let points = 72; // Gender lock baseline
    const vLang = v.languageCode.toLowerCase();
    const vHaystack = `${v.id} ${v.displayName} ${v.persona} ${v.description} ${v.accent}`.toLowerCase();

    // Language & accent match (crucial for Hinglish / Hindi vs Western English)
    if (vLang === targetLang) {
      points += 15;
    } else if (
      (targetLang.includes("in") && vLang.includes("in")) ||
      (targetLang.startsWith("en") && vLang.startsWith("en"))
    ) {
      points += 9;
    }

    // Native Hinglish influencer / creator / podcaster boost
    if (/commercial|influencer|podcaster|assistant|storyteller|host|friend|creator/i.test(vHaystack)) {
      points += 4;
    }
    if (targetLang.includes("in") && /hinglish/i.test(vHaystack)) {
      points += 3;
    }

    // Pitch register lock
    if (v.pitch === targetPitch) {
      points += 5;
    } else if (
      (v.pitch === "medium" && (targetPitch === "low" || targetPitch === "high")) ||
      (targetPitch === "medium" && (v.pitch === "low" || v.pitch === "high"))
    ) {
      points += 2;
    }

    // Texture / persona keyword overlap
    let kwHits = 0;
    for (const tok of kwTokens) {
      if (vHaystack.includes(tok)) kwHits++;
    }
    points += Math.min(4, kwHits * 1.2);

    // Age proximity bonus
    const vAgeMatch = v.description.match(/(\d{2})-year-old/i);
    if (vAgeMatch) {
      const diff = Math.abs(Number(vAgeMatch[1]) - targetAge);
      if (diff <= 8) points += 2;
      else if (diff > 20) points -= 2;
    }

    if (criteria.preferredVoiceId && v.id === criteria.preferredVoiceId) {
      points += 2;
    }

    const similarityScore = Math.min(99, Math.max(82, Math.round(points)));
    return {
      id: v.id,
      displayName: `${v.displayName} (${v.languageCode})`,
      gender: v.gender,
      languageCode: v.languageCode,
      pitch: v.pitch,
      description: v.description || `${v.accent} · ${v.persona}`,
      similarityScore,
    };
  });

  scored.sort((a, b) => b.similarityScore - a.similarityScore);
  return scored.slice(0, 5);
}

function pcm24kToWavBuffer(pcm: Buffer): Buffer {
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function synthesizeViaLiveAudio(
  scriptText: string,
  voiceName: string,
  styleDirection: string
): Promise<Buffer> {
  const cleanedText = scriptText
    .replace(/<breath>/gi, "...")
    .replace(/<laugh>|<gasp>|\|mhm\||\|yeah\|/gi, ", ")
    .replace(/\s+/g, " ")
    .trim();

  const pcmChunks: Buffer[] = [];
  let resolveTurn!: () => void;
  let rejectTurn!: (err: Error) => void;
  const turnDone = new Promise<void>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });

  const connectTimeoutMs = isServerlessRuntime() ? 4200 : 12000;
  const session = await withTimeout(
    getLiveAiClient().live.connect({
      model: "gemini-4-live",
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
        systemInstruction: `CRITICAL VOICEOVER BOOTH RULE: You are an automated voiceover narrator. Read ONLY the exact script text the user sends verbatim word-for-word. NEVER add greetings, intros, explanations, or phrases like "Sure" or "Okay". Do not translate or alter any Hindi or English words. Performance style: ${styleDirection || "Energetic Indian Hinglish Reel King voice with immediate word-1 hook pressure, dost-style friendly sarcasm, crisp pauses, and full-volume punchline."}`,
      },
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          for (const part of message.serverContent?.modelTurn?.parts ?? []) {
            if (part.inlineData?.data) {
              pcmChunks.push(Buffer.from(part.inlineData.data, "base64"));
            }
          }
          if (message.serverContent?.turnComplete) {
            resolveTurn();
          }
        },
        onerror: (e: unknown) => {
          const msg = e instanceof Error ? e.message : "Live voice stream failed.";
          rejectTurn(new Error(msg));
        },
      },
    }),
    connectTimeoutMs,
    "Live voice stream connection timed out."
  );

  try {
    session.sendClientContent({
      turns: [{ role: "user", parts: [{ text: cleanedText }] }],
      turnComplete: true,
    });
    const timeoutMs = isServerlessRuntime()
      ? Math.min(6800, Math.max(4500, cleanedText.length * 55))
      : Math.min(45000, Math.max(15000, cleanedText.length * 90));
    await Promise.race([
      turnDone,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } finally {
    try {
      session.close();
    } catch {
      // ignore close errors
    }
  }

  const pcm = Buffer.concat(pcmChunks);
  if (pcm.length === 0) {
    throw new Error("No audio returned by Live voice synthesizer.");
  }
  return pcm24kToWavBuffer(pcm);
}

async function callWithRateLimitRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 2
): Promise<T> {
  const effectiveRetries = isServerlessRuntime() ? 0 : maxRetries;
  let lastError: unknown;
  for (let attempt = 0; attempt <= effectiveRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isRateLimitError(err) || isDailyQuotaError(err) || attempt === effectiveRetries) {
        throw err;
      }
      const suggested = extractRetryDelayMs(err);
      const backoff = suggested ?? (1400 * Math.pow(2, attempt) + Math.floor(Math.random() * 400));
      await sleep(backoff);
    }
  }
  throw lastError;
}

const responseCache = new Map<string, unknown>();
function cacheKey(prefix: string, payload: string): string {
  return `${prefix}:${crypto.createHash("sha256").update(payload).digest("hex")}`;
}
function setCache(key: string, value: unknown): void {
  if (responseCache.size >= 250) {
    const firstKey = responseCache.keys().next().value;
    if (firstKey) responseCache.delete(firstKey);
  }
  responseCache.set(key, value);
}

function parseJsonResponse<T = Record<string, unknown>>(text?: string): T {
  const cleaned = (text ?? "{}")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned || "{}") as T;
}

function parseGeminiError(
  err: unknown,
  isPaidModel = false
): { status: number; message: string; requiresPaidKey: boolean } {
  const anyErr = err as { status?: number; message?: string; error?: { code?: number; message?: string; status?: string } };
  let rawMessage =
    anyErr?.error?.message ||
    anyErr?.message ||
    "An unexpected error occurred while communicating with Gemini.";

  // Unwrap serialized JSON error payloads returned inside SDK Error.message
  if (rawMessage.trim().startsWith("{")) {
    try {
      const parsedJson = JSON.parse(rawMessage);
      const inner = parsedJson?.error?.message || parsedJson?.message;
      if (typeof inner === "string" && inner.trim()) {
        if (inner.trim().startsWith("{")) {
          try {
            const deep = JSON.parse(inner);
            if (typeof deep?.error?.message === "string") rawMessage = deep.error.message;
          } catch {
            rawMessage = inner;
          }
        } else {
          rawMessage = inner;
        }
      }
    } catch {
      // keep rawMessage
    }
  }

  const statusCode =
    anyErr?.status ||
    anyErr?.error?.code ||
    (rawMessage.includes("403")
      ? 403
      : rawMessage.includes("429")
        ? 429
        : rawMessage.includes("404") || rawMessage.includes("NOT_FOUND")
          ? 404
          : 500);

  if (
    statusCode === 403 ||
    rawMessage.includes("PERMISSION_DENIED") ||
    rawMessage.includes("API_KEY_INVALID")
  ) {
    return {
      status: 403,
      message: isPaidModel
        ? "This music model requires a billing-enabled API key. Please select a paid API key in Settings > Secrets, or use the unlimited Local Synth Engine."
        : "API key is missing or invalid. Please check your Gemini API key in the Settings > Secrets panel.",
      requiresPaidKey: isPaidModel,
    };
  }

  if (
    statusCode === 429 ||
    rawMessage.includes("RESOURCE_EXHAUSTED") ||
    rawMessage.toLowerCase().includes("quota") ||
    rawMessage.toLowerCase().includes("billing")
  ) {
    return {
      status: 429,
      message: isPaidModel
        ? "Lyria music quota exceeded or requires a paid API key. Switch to the Local Synth Engine tab for unlimited free background tracks, or add a billing-enabled key in Settings > Secrets."
        : "Gemini free-tier RPM limit is temporarily busy even after auto-retry. Wait 10-15 seconds before retrying, or switch Synthesis Engine to High-Quota Fast mode.",
      requiresPaidKey: isPaidModel,
    };
  }

  if (statusCode === 404 || rawMessage.includes("NOT_FOUND")) {
    return {
      status: 404,
      message: isPaidModel
        ? "The selected Lyria model endpoint was not found or is unavailable for this key. Switch to the unlimited Local Synth Engine or select a billing-enabled API key in Settings > Secrets."
        : rawMessage,
      requiresPaidKey: isPaidModel,
    };
  }

  if (rawMessage.toLowerCase().includes("timed out")) {
    return {
      status: 504,
      message:
        "Voice synthesis timed out before the serverless function limit. Try a shorter script, switch TTS Engine to High-Quota Fast, or use Offline Script Rehearsal.",
      requiresPaidKey: false,
    };
  }

  return {
    status: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
    message: rawMessage,
    requiresPaidKey: false,
  };
}

function normalizeAudioMime(mimeType?: string, fileName?: string): string {
  const lower = (mimeType || "").toLowerCase();
  const ext = (fileName || "").toLowerCase();
  if (lower.includes("video/mp4") || ext.endsWith(".mp4")) {
    return "video/mp4";
  }
  if (lower.includes("video/quicktime") || ext.endsWith(".mov")) {
    return "video/quicktime";
  }
  if (lower.includes("video/webm")) {
    return "video/webm";
  }
  if (lower.includes("mp3") || lower.includes("mpeg") || ext.endsWith(".mp3")) {
    return "audio/mpeg";
  }
  if (lower.includes("wav") || ext.endsWith(".wav")) {
    return "audio/wav";
  }
  if (lower.includes("ogg") || ext.endsWith(".ogg")) {
    return "audio/ogg";
  }
  if (lower.includes("webm") || ext.endsWith(".webm")) {
    return "audio/webm";
  }
  if (lower.includes("mp4") || lower.includes("m4a") || ext.endsWith(".m4a")) {
    return "audio/mp4";
  }
  if (lower.includes("flac") || ext.endsWith(".flac")) {
    return "audio/flac";
  }
  return mimeType || "audio/mpeg";
}

function splitScriptIntoChunks(script: string, maxChars = 2200): string[] {
  const trimmed = script.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  const paragraphs = trimmed.split(/\n+/).filter((p) => p.trim());
  const chunks: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    const sentences = para.match(/[^.!?]+[.!?]*\s*/g) || [para];
    for (const sentence of sentences) {
      if ((current + " " + sentence).trim().length > maxChars && current.trim()) {
        chunks.push(current.trim());
        current = sentence;
      } else {
        current = (current + " " + sentence).trim();
      }
    }
  }
  if (current.trim()) {
    chunks.push(current.trim());
  }
  return chunks.length > 0 ? chunks : [trimmed];
}

function applyProsodicBeatsVerbatim(text: string): string {
  // Keeps 100% of Hindi & English words untouched; adds pure timing punctuation before twist words & hook openers
  let out = text.trim();

  // Opening attention trigger beat if not already punctuated
  out = out.replace(
    /^(Bhai|Suno|Dekho|Arre|Wait|Listen|Stop|Ek second|Sach bataun|Seedhi baat|Yaar|Listen up)(?!\s*[,.\-—!?])\s+/i,
    "$1... "
  );

  // Subtle comic-timing pause before Hinglish contrast/reveal connectors (only when not preceded by punctuation)
  out = out.replace(
    /([^,.\-—!?\n])\s+\b(par|lekin|magar|tabhi|kyunki|matlab|jabki|sach mein|literally|actually)\b\s+/gi,
    "$1 — $2 "
  );

  return out;
}

function formatHinglishReelScript(script: string, matchCadence: boolean): string {
  const clean = script.trim().replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  if (!matchCadence) return clean;

  const sentences =
    clean
      .match(/[^.!?\n]+[.!?]?/g)
      ?.map((s) => s.trim())
      .filter(Boolean) || [clean];

  const beatFormatted = sentences.map((s, idx) =>
    idx === 0 ? applyProsodicBeatsVerbatim(s) : applyProsodicBeatsVerbatim(s)
  );

  if (beatFormatted.length === 1) {
    return beatFormatted[0];
  }
  if (beatFormatted.length === 2) {
    return `${beatFormatted[0]} <breath>\n${beatFormatted[1]}`;
  }
  const hook = beatFormatted[0];
  const punchline = beatFormatted[beatFormatted.length - 1];
  const body = beatFormatted.slice(1, -1).join(" ");
  return `${hook} <breath>\n${body} <breath>\n${punchline}`;
}

function buildHinglishReelParts(
  chunkText: string,
  styles: {
    hookStyle: string;
    bodyStyle: string;
    punchlineStyle: string;
  }
): Array<{ text: string; speechMetadata: { style: string } }> {
  const sentences =
    chunkText
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean) || [chunkText.trim()];

  if (sentences.length <= 1) {
    // Even for a 1-sentence script, split at dash/ellipsis/comma if long enough so hook & punchline get dedicated pressure
    const single = sentences[0] || chunkText.trim();
    const splitMatch = single.match(/^(.{12,90}?(?:\.\.\.|—|,|:))\s+(.{12,})$/);
    if (splitMatch) {
      return [
        { text: splitMatch[1].trim(), speechMetadata: { style: styles.hookStyle } },
        { text: splitMatch[2].trim(), speechMetadata: { style: styles.punchlineStyle } },
      ];
    }
    return [{ text: single, speechMetadata: { style: styles.hookStyle } }];
  }

  if (sentences.length === 2) {
    return [
      { text: sentences[0], speechMetadata: { style: styles.hookStyle } },
      { text: sentences[1], speechMetadata: { style: styles.punchlineStyle } },
    ];
  }

  const hookText = sentences[0];
  const bodyText = sentences.slice(1, -1).join(" ");
  const punchlineText = sentences[sentences.length - 1];

  return [
    { text: hookText, speechMetadata: { style: styles.hookStyle } },
    { text: bodyText, speechMetadata: { style: styles.bodyStyle } },
    { text: punchlineText, speechMetadata: { style: styles.punchlineStyle } },
  ];
}

function concatWavBuffers(wavBuffers: Buffer[]): Buffer {
  if (wavBuffers.length === 0) return Buffer.alloc(0);
  if (wavBuffers.length === 1) return wavBuffers[0];

  const header = Buffer.from(wavBuffers[0].subarray(0, 44));
  const pcmParts = wavBuffers.map((buf) => (buf.length > 44 ? buf.subarray(44) : buf));
  const totalPcmBytes = pcmParts.reduce((acc, p) => acc + p.length, 0);

  // Update RIFF chunk size (offset 4) and data subchunk size (offset 40)
  header.writeUInt32LE(36 + totalPcmBytes, 4);
  header.writeUInt32LE(totalPcmBytes, 40);

  return Buffer.concat([header, ...pcmParts]);
}

async function computeMultimodalEmbedding(
  ai: GoogleGenAI,
  input: {
    text?: string;
    audioBase64?: string;
    audioMimeType?: string;
    imageBase64?: string;
    imageMimeType?: string;
  }
): Promise<number[]> {
  const contents: Array<string | { inlineData: { data: string; mimeType: string } }> = [];

  if (input.text && input.text.trim()) {
    contents.push(input.text.trim());
  }
  if (input.audioBase64 && input.audioMimeType) {
    contents.push({
      inlineData: {
        data: input.audioBase64,
        mimeType: input.audioMimeType,
      },
    });
  }
  if (input.imageBase64 && input.imageMimeType) {
    contents.push({
      inlineData: {
        data: input.imageBase64,
        mimeType: input.imageMimeType,
      },
    });
  }

  if (contents.length === 0) {
    return [];
  }

  try {
    const result = await ai.models.embedContent({
      model: "gemini-embedding-2",
      contents,
    });
    const vectors = (result.embeddings ?? [])
      .map((e) => e.values ?? [])
      .filter((v) => v.length > 0);
    return averageVectors(vectors);
  } catch (err) {
    // If multimodal inlineData fails (e.g. unsupported container or payload limit) and text fallback exists, compute text embedding
    if (input.text && input.text.trim() && (input.audioBase64 || input.imageBase64)) {
      const textResult = await ai.models.embedContent({
        model: "gemini-embedding-2",
        contents: [input.text.trim()],
      });
      const vec = textResult.embeddings?.[0]?.values ?? [];
      return normalizeVector(vec);
    }
    throw err;
  }
}

export function createApiApp(): express.Express {
  const app = express();

  // Normalize Netlify Function paths (e.g. /.netlify/functions/api/...) and enable CORS for cross-origin static hosts (GitHub Pages)
  app.use((req, res, next) => {
    if (req.url.startsWith("/.netlify/functions/api")) {
      const stripped = req.url.replace(/^\/\.netlify\/functions\/api/, "") || "/";
      req.url = stripped.startsWith("/api") ? stripped : `/api${stripped.startsWith("/") ? "" : "/"}${stripped}`;
    }
    if (/^(\/api){2,}(\/|\?|$)/.test(req.url)) {
      req.url = req.url.replace(/^(\/api){2,}/, "/api");
    }
    if (req.path.startsWith("/api/") || req.path === "/api") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: "60mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
      runtime: isServerlessRuntime() ? "serverless" : "server",
    });
  });

  app.get("/api/voices/catalog", async (req, res) => {
    try {
      const lang = String(req.query.lang || "").toLowerCase();
      const gender = String(req.query.gender || "").toLowerCase();
      const registry = await getVoiceRegistry();
      const filtered = registry.filter((v) => {
        if (lang && !v.languageCode.toLowerCase().includes(lang)) return false;
        if (gender && v.gender.toLowerCase() !== gender) return false;
        return true;
      });
      res.json({ voices: filtered.slice(0, 120), total: filtered.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Failed to load voice catalog." });
    }
  });

  // 1. MP3 / Audio Understanding + Transcription (Single-Call Quota-Optimized + Cached)
  app.post("/api/audio/analyze", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const { audioBase64, mimeType, fileName } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        fileName?: string;
      };

      if (!audioBase64) {
        res.status(400).json({ error: "Missing audio data." });
        return;
      }

      const safeMime = normalizeAudioMime(mimeType, fileName);
      const key = cacheKey("analyze", `${safeMime}:${audioBase64.slice(0, 4096)}:${audioBase64.length}`);
      const cached = responseCache.get(key);
      if (cached) {
        res.json(cached);
        return;
      }

      const ai = getAiClient();
      const audioPart = {
        inlineData: {
          mimeType: safeMime,
          data: audioBase64,
        },
      };

      const analysisPrompt = `Analyze this audio file (${fileName || "uploaded audio"}) as an expert music supervisor and audio producer. Transcribe all spoken dialogue/lyrics accurately (or write '[Instrumental / No speech detected]' if there is no speech) and extract its content, pacing, mood, acoustic textures, and an ideal background music prompt.`;

      const schema = {
        type: Type.OBJECT,
        properties: {
          transcript: {
            type: Type.STRING,
            description: "Accurate verbatim transcript of spoken words/lyrics, or '[Instrumental / No speech detected]'.",
          },
          title: {
            type: Type.STRING,
            description: "A crisp 3-6 word editorial title summarizing this audio clip.",
          },
          summary: {
            type: Type.STRING,
            description: "A concise 2-sentence description of what is heard in the audio.",
          },
          audioCategory: {
            type: Type.STRING,
            description:
              "One of: Speech & Narration, Podcast & Dialogue, Music & Instrumental, Ambient & Field Recording, Mixed Production.",
          },
          mood: {
            type: Type.STRING,
            description: "2-3 mood descriptors, e.g. 'Warm, Reflective, Intimate'.",
          },
          energyLevel: {
            type: Type.STRING,
            description: "One of: Low, Moderate, High, Dynamic.",
          },
          estimatedBpm: {
            type: Type.INTEGER,
            description: "Suggested or detected tempo in BPM (e.g. 72 to 130).",
          },
          keyTextures: {
            type: Type.STRING,
            description: "Primary vocal qualities, instruments, or sonic textures heard.",
          },
          speechCadence: {
            type: Type.STRING,
            description: "Pacing and delivery notes (or rhythmic flow if instrumental).",
          },
          recommendedBgMusicPrompt: {
            type: Type.STRING,
            description:
              "A rich, ready-to-generate background music prompt tailored to underscore this audio.",
          },
          recommendedDuckingDb: {
            type: Type.NUMBER,
            description: "Recommended background music level reduction in dB when voice plays, e.g. -14.",
          },
          tags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "3 to 5 concise semantic descriptors.",
          },
        },
        required: [
          "transcript",
          "title",
          "summary",
          "audioCategory",
          "mood",
          "energyLevel",
          "estimatedBpm",
          "keyTextures",
          "speechCadence",
          "recommendedBgMusicPrompt",
          "recommendedDuckingDb",
          "tags",
        ],
      };

      const withAnalyzeTimeout = <T,>(p: Promise<T>, ms: number) =>
        Promise.race([
          p,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Audio analysis timed out")), ms)
          ),
        ]);

      const runAnalyze = (model: string, timeoutMs: number) =>
        withAnalyzeTimeout(
          ai.models.generateContent({
            model,
            contents: { parts: [audioPart, { text: analysisPrompt }] },
            config: {
              responseMimeType: "application/json",
              responseSchema: schema,
            },
          }),
          timeoutMs
        );

      let analysisResult;
      try {
        analysisResult = await runAnalyze("gemini-3.5-flash-lite", 22000);
      } catch {
        analysisResult = await runAnalyze("gemini-4-hydrogen", 25000);
      }

      const rawJson = (analysisResult.text ?? "{}").trim();
      let parsedData: Record<string, unknown>;
      try {
        parsedData = JSON.parse(rawJson);
      } catch {
        parsedData = {
          transcript: "",
          title: fileName || "Uploaded Audio",
          summary: rawJson || "Audio analyzed.",
          audioCategory: "Mixed Production",
          mood: "Balanced, Clear",
          energyLevel: "Moderate",
          estimatedBpm: 92,
          keyTextures: "Clear foreground audio",
          speechCadence: "Natural conversational pacing",
          recommendedBgMusicPrompt:
            "Subtle warm ambient Rhodes chords and soft brushed percussion at 92 BPM, spacious mix leaving midrange clear for voiceover",
          recommendedDuckingDb: -14,
          tags: ["audio", "underscore", "studio"],
        };
      }

      const transcript = String(parsedData.transcript || "").trim();
      const { transcript: _ignored, ...analysis } = parsedData;

      const payload = {
        transcript,
        analysis,
        embedding: [] as number[],
      };
      setCache(key, payload);
      res.json(payload);
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message, requiresPaidKey: parsed.requiresPaidKey });
    }
  });

  // 2. Text-to-Speech Studio (Single-Speaker, Voice Design, & Dual-Speaker Dialogue)
  app.post("/api/tts/generate", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const {
        mode = "single",
        text = "",
        voiceName = "Kore",
        style = "",
        qualityTier = "auto",
        speaker1Name = "Alex",
        speaker1Voice = "Puck",
        speaker1Style = "Warm, engaging host",
        speaker2Name = "Sam",
        speaker2Voice = "Kore",
        speaker2Style = "Articulate, thoughtful co-host",
        turns = [],
      } = req.body as {
        mode?: "single" | "voice-design" | "dialogue";
        text?: string;
        voiceName?: string;
        style?: string;
        qualityTier?: "auto" | "high-quota" | "live-studio";
        speaker1Name?: string;
        speaker1Voice?: string;
        speaker1Style?: string;
        speaker2Name?: string;
        speaker2Voice?: string;
        speaker2Style?: string;
        turns?: Array<{ speaker: string; text: string }>;
      };

      const ttsAi = getTtsAiClient();

      let base64Audio = "";
      let modelUsed = "gemini-3.8-flash-lite-tts";

      if (mode === "dialogue") {
        modelUsed = "gemini-3.8-flash-tts";
        const validTurns = (turns || []).filter((t) => t.text && t.text.trim());
        if (validTurns.length === 0) {
          res.status(400).json({ error: "Please add at least one dialogue line." });
          return;
        }

        const parts = validTurns.map((turn) => {
          const isFirst = turn.speaker === speaker1Name || turn.speaker === "1";
          const spkName = isFirst ? speaker1Name : speaker2Name;
          const spkStyle = isFirst ? speaker1Style : speaker2Style;
          return {
            text: `${spkName}: ${turn.text.trim()}`,
            speechMetadata: {
              speaker: spkName,
              ...(spkStyle.trim() ? { style: spkStyle.trim() } : {}),
            },
          };
        });

        const useLiveDialogue =
          qualityTier === "live-studio" || Date.now() < flashTtsCooldownUntil;

        if (!useLiveDialogue) {
          try {
            const response = await callWithRateLimitRetry(() =>
              ttsAi.models.generateContent({
                model: "gemini-3.8-flash-tts",
                contents: [{ role: "user", parts }],
                config: {
                  responseModalities: ["AUDIO"],
                  speechConfig: {
                    multiSpeakerVoiceConfig: {
                      speakerVoiceConfigs: [
                        {
                          speaker: speaker1Name,
                          voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: speaker1Voice },
                          },
                        },
                        {
                          speaker: speaker2Name,
                          voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: speaker2Voice },
                          },
                        },
                      ],
                    },
                  },
                },
              })
            );
            base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || "";
          } catch (err) {
            if (!isRateLimitError(err)) throw err;
            if (isDailyQuotaError(err)) {
              flashTtsCooldownUntil = Date.now() + 15 * 60 * 1000;
            }
          }
        }

        if (!base64Audio) {
          modelUsed = "gemini-4-live";
          const turnWavs: Buffer[] = [];
          for (const turn of validTurns) {
            const isFirst = turn.speaker === speaker1Name || turn.speaker === "1";
            const spkVoice = isFirst ? speaker1Voice : speaker2Voice;
            const spkStyle = isFirst ? speaker1Style : speaker2Style;
            turnWavs.push(await synthesizeViaLiveAudio(turn.text.trim(), spkVoice, spkStyle));
          }
          base64Audio = concatWavBuffers(turnWavs).toString("base64");
        }
      } else {
        if (!text.trim()) {
          res.status(400).json({ error: "Please enter text to synthesize." });
          return;
        }

        const ttsCacheKey = cacheKey(
          "tts-gen",
          JSON.stringify({ mode, text: text.trim(), voiceName, style: style.trim(), qualityTier })
        );
        const cachedTts = responseCache.get(ttsCacheKey);
        if (cachedTts) {
          res.json(cachedTts);
          return;
        }

        const now = Date.now();
        const baseOrder: Array<"gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts" | "gemini-4-live"> =
          qualityTier === "live-studio"
            ? ["gemini-4-live", "gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"]
            : qualityTier === "high-quota"
              ? ["gemini-3.8-flash-lite-tts", "gemini-4-live", "gemini-3.8-flash-tts"]
              : mode === "voice-design"
                ? ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-4-live"]
                : ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts", "gemini-4-live"];

        const engineOrder = [
          ...baseOrder.filter((m) => {
            if (m === "gemini-3.8-flash-tts") return now >= flashTtsCooldownUntil;
            if (m === "gemini-3.8-flash-lite-tts") return now >= liteTtsCooldownUntil;
            return now >= liveTtsCooldownUntil;
          }),
          ...baseOrder.filter((m) => {
            if (m === "gemini-3.8-flash-tts") return now < flashTtsCooldownUntil;
            if (m === "gemini-3.8-flash-lite-tts") return now < liteTtsCooldownUntil;
            return now < liveTtsCooldownUntil;
          }),
        ];
        modelUsed = engineOrder[0];

        const chunks = splitScriptIntoChunks(text.trim(), 1800);
        const wavBuffers: Buffer[] = [];

        const serverlessDeadline = Date.now() + 8200;
        const remainingCallBudget = () =>
          isServerlessRuntime() ? Math.max(1500, serverlessDeadline - Date.now()) : 45000;

        const runSingleTts = (m: string, chunkText: string, targetVoice: string) => {
          const callPromise = callWithRateLimitRetry(
            () =>
              ttsAi.models.generateContent({
                model: m,
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: chunkText,
                        ...(style.trim() ? { speechMetadata: { style: style.trim() } } : {}),
                      },
                    ],
                  },
                ],
                config: {
                  responseModalities: ["AUDIO"],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName: targetVoice },
                    },
                  },
                },
              }),
            1
          );
          if (!isServerlessRuntime()) return callPromise;
          return withTimeout(
            callPromise,
            Math.min(5800, remainingCallBudget()),
            `TTS engine ${m} timed out on serverless runtime.`
          );
        };

        for (let i = 0; i < chunks.length; i++) {
          if (i > 0) await sleep(isServerlessRuntime() ? 100 : 350);
          let chunkBuf: Buffer | null = null;
          let lastErr: unknown;
          for (const engine of engineOrder) {
            if (isServerlessRuntime() && Date.now() >= serverlessDeadline - 700) {
              break;
            }
            try {
              if (engine === "gemini-4-live") {
                const livePromise = synthesizeViaLiveAudio(chunks[i], voiceName, style);
                chunkBuf = isServerlessRuntime()
                  ? await withTimeout(
                      livePromise,
                      Math.min(6200, remainingCallBudget()),
                      "Live TTS timed out on serverless runtime."
                    )
                  : await livePromise;
                modelUsed = engine;
                break;
              }
              const resChunk = await runSingleTts(engine, chunks[i], voiceName);
              const chunkB64 = resChunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
              if (chunkB64) {
                chunkBuf = Buffer.from(chunkB64, "base64");
                modelUsed = engine;
                break;
              }
            } catch (err) {
              lastErr = err;
              if (isRateLimitError(err)) {
                const cooldownMs = isDailyQuotaError(err) ? 15 * 60 * 1000 : 45 * 1000;
                if (engine === "gemini-3.8-flash-tts") flashTtsCooldownUntil = Date.now() + cooldownMs;
                else if (engine === "gemini-3.8-flash-lite-tts") liteTtsCooldownUntil = Date.now() + cooldownMs;
                else liveTtsCooldownUntil = Date.now() + 25 * 1000;
                continue;
              }
            }
          }
          if (!chunkBuf) {
            throw lastErr || new Error("No audio returned by Gemini TTS.");
          }
          wavBuffers.push(chunkBuf);
        }

        base64Audio = concatWavBuffers(wavBuffers).toString("base64");
        const payload = {
          audioDataUrl: `data:audio/wav;base64,${base64Audio}`,
          mimeType: "audio/wav",
          modelUsed,
          embedding: [],
        };
        setCache(ttsCacheKey, payload);
        res.json(payload);
        return;
      }

      if (!base64Audio) {
        res.status(502).json({ error: "No audio returned by Gemini TTS." });
        return;
      }

      res.json({
        audioDataUrl: `data:audio/wav;base64,${base64Audio}`,
        mimeType: "audio/wav",
        modelUsed,
        embedding: [],
      });
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message, requiresPaidKey: parsed.requiresPaidKey });
    }
  });

  // 2b. Deep 7-Pillar Forensic Voice Delivery & Hinglish Reel King Analyzer (MP3/MP4)
  app.post("/api/voice/analyze-style", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const { mediaBase64, mimeType, fileName, acoustics, analysisHint, transcriptHint } =
        req.body as {
          mediaBase64?: string;
          mimeType?: string;
          fileName?: string;
          acoustics?: {
            durationSec?: number;
            rms?: number;
            zcrHz?: number;
            onsetRatePerSec?: number;
            pauseRatio?: number;
            openingEnergyRatio?: number;
            estimatedPitchHz?: number;
            estimatedGender?: "Male" | "Female";
          };
          analysisHint?: {
            title?: string;
            mood?: string;
            energyLevel?: string;
            speechCadence?: string;
            keyTextures?: string;
          };
          transcriptHint?: string;
        };

      if (!mediaBase64) {
        res.status(400).json({ error: "Missing MP3 or MP4 file data." });
        return;
      }

      const safeMime = normalizeAudioMime(mimeType, fileName);
      const key = cacheKey(
        "style",
        `${safeMime}:${mediaBase64.slice(0, 4096)}:${mediaBase64.length}:${transcriptHint ? transcriptHint.slice(0, 120) : ""}`
      );
      const cached = responseCache.get(key);
      if (cached) {
        res.json(cached);
        return;
      }

      const ai = getAiClient();
      const pitchHint = acoustics?.estimatedPitchHz
        ? `Measured acoustic F0 pitch ~${acoustics.estimatedPitchHz} Hz (likely ${acoustics.estimatedGender || "Male"}), speech pace ~${Math.round(135 + (acoustics.onsetRatePerSec ?? 2) * 14)} WPM, pause ratio ${Math.round((acoustics.pauseRatio ?? 0.2) * 100)}%.`
        : "";
      const hintSummary = [
        pitchHint,
        analysisHint?.mood ? `Mood: ${analysisHint.mood}.` : "",
        analysisHint?.energyLevel ? `Energy: ${analysisHint.energyLevel}.` : "",
        analysisHint?.speechCadence ? `Cadence: ${analysisHint.speechCadence}.` : "",
        transcriptHint ? `Transcript reference: "${transcriptHint.slice(0, 500)}".` : "",
      ]
        .filter(Boolean)
        .join(" ");

      const stylePrompt = `You are an elite Hinglish "Reel King" vocal director and forensic acoustic profiler. Listen closely to this ${fileName || "media"} audio and decode ALL 7 pillars + exact speaker timbre so our voice engine reproduces an ultra-similar match on new scripts:
${hintSummary ? `Measured Acoustic & Media Context: ${hintSummary}\n` : ""}1. Speaker Identity: Exact gender ('Male' or 'Female'), primary language/accent code ('en-IN' for Indian Hinglish/Indian English, 'hi-IN' for pure Hindi/Urdu/regional Hindi, 'en-US' for American English, 'en-GB' for British English), pitchHeight ('low', 'medium', 'high'), vocalAgeRange (e.g. '20-28', '30-40'), and descriptive vocalTextureKeywords (e.g. 'enthusiastic energetic bright crisp warm witty influencer podcaster').
2. Opening Hook: How syllable #1 hits with immediate chest pressure and curiosity lift.
3. Vocal Pressure Arc: How open-throat and forward the projection stays end-to-end.
4. Pressure Points: How contrast words, numbers, and Hinglish punch words get sharp emphasis.
5. Pronunciation: Hindi dental/retroflex clarity + clean Indian-English articulation.
6. Expression & Vibe: Friendly dost warmth, natural sarcasm, and playful shararat.
7. Punctuation & Comic Timing + Punchline: Micro-pauses before reveals and full-volume final syllable impact.`;

      const styleSchema = {
        type: Type.OBJECT,
        properties: {
          profileName: {
            type: Type.STRING,
            description: "Short descriptive name, e.g. 'Reel King — Friendly Hinglish Sarcasm'.",
          },
          speakerGender: {
            type: Type.STRING,
            description: "Must be exactly one of: Male, Female.",
          },
          languageCode: {
            type: Type.STRING,
            description: "Best accent/language match: 'en-IN', 'hi-IN', 'en-US', or 'en-GB'.",
          },
          pitchCategory: {
            type: Type.STRING,
            description: "Must be one of: low, medium, high.",
          },
          vocalAgeRange: {
            type: Type.STRING,
            description: "Estimated speaker age range, e.g. '22-28' or '30-42'.",
          },
          vocalTextureKeywords: {
            type: Type.STRING,
            description: "6-10 descriptive vocal & persona keywords like 'enthusiastic, bright, crisp, influencer, witty, warm, youthful'.",
          },
          closestPrebuiltVoice: {
            type: Type.STRING,
            description: "Fallback core voice matching speakerGender — Male: Puck/Fenrir/Charon; Female: Kore/Zephyr.",
          },
          languageMix: {
            type: Type.STRING,
            description: "e.g. 'Hinglish (Hindi + English)', 'Hindi', or 'English'.",
          },
          accentAndTimbre: {
            type: Type.STRING,
            description:
              "Exact regional accent (e.g. native Indian Hinglish Delhi/Mumbai creator), vocal age, pitch height, and chest resonance timbre.",
          },
          voiceDesignStyle: {
            type: Type.STRING,
            description: "Comprehensive overall Voice Design direction (45-65 words).",
          },
          hookVoiceDesignStyle: {
            type: Type.STRING,
            description:
              "Actionable TTS Voice Design cue (40-60 words) for Opening Hook ONLY: native accent/timbre, immediate word-one chest pressure, upward scroll-stopping lift, zero hesitation.",
          },
          bodyVoiceDesignStyle: {
            type: Type.STRING,
            description:
              "Actionable TTS Voice Design cue (40-60 words) for Body ONLY: sustained open vocal pressure, friendly dost-style sarcasm and shararat smirk, sharp staccato stress on key pressure words, crisp Hindi/Indian-English clarity, comic-timing pauses.",
          },
          punchlineVoiceDesignStyle: {
            type: Type.STRING,
            description:
              "Actionable TTS Voice Design cue (40-60 words) for Final Punchline ONLY: full open-throat chest projection right through the very last syllable, cheeky grin, zero fade-out or volume drop at the end.",
          },
          toneSummary: {
            type: Type.STRING,
            description: "Concise summary of vocal friendliness, sarcasm, and warmth.",
          },
          energyLevel: {
            type: Type.STRING,
            description: "One of: Calm, Measured, Engaging, High-Energy, Dramatic.",
          },
          openingHookPattern: {
            type: Type.STRING,
            description: "Word-one attention pressure, pitch curve, and post-hook beat.",
          },
          vocalPressureArc: {
            type: Type.STRING,
            description: "How open and powerful the vocal pressure stays across the whole clip.",
          },
          pressurePoints: {
            type: Type.STRING,
            description: "How key words are separated and stressed cleanly.",
          },
          expressionAndSarcasm: {
            type: Type.STRING,
            description: "Friendly buddy vibe, natural sarcasm, and playful shararat.",
          },
          pauseAndRhythmPattern: {
            type: Type.STRING,
            description: "Exact pause beats and cinematic comic timing.",
          },
          punchlineImpact: {
            type: Type.STRING,
            description: "How the final punchline lands at full power without fading.",
          },
          wordClarityNotes: {
            type: Type.STRING,
            description: "Hindi + English pronunciation clarity and syllable crispness.",
          },
          recommendedMasteringPreset: {
            type: Type.STRING,
            description: "Must be one of: reel-punch, warm-friendly, raw.",
          },
          speechRateWpm: {
            type: Type.INTEGER,
            description: "Estimated speaking rate in words per minute (e.g. 130 to 190).",
          },
          referenceTranscript: {
            type: Type.STRING,
            description: "Verbatim transcript of the spoken words with exact punctuation reflecting pauses.",
          },
        },
        required: [
          "profileName",
          "speakerGender",
          "languageCode",
          "pitchCategory",
          "vocalTextureKeywords",
          "closestPrebuiltVoice",
          "accentAndTimbre",
          "voiceDesignStyle",
          "hookVoiceDesignStyle",
          "bodyVoiceDesignStyle",
          "punchlineVoiceDesignStyle",
          "toneSummary",
          "energyLevel",
          "recommendedMasteringPreset",
          "speechRateWpm",
          "referenceTranscript",
        ],
      };

      const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
        Promise.race([
          promise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
          ),
        ]);

      const runAnalyzeStyle = (model: string, timeoutMs: number) =>
        withTimeout(
          ai.models.generateContent({
            model,
            contents: {
              parts: [
                { inlineData: { mimeType: safeMime, data: mediaBase64 } },
                { text: stylePrompt },
              ],
            },
            config: {
              responseMimeType: "application/json",
              responseSchema: styleSchema,
            },
          }),
          timeoutMs,
          model
        );

      let parsed: Record<string, unknown> | null = null;
      let offlineFallback = false;

      try {
        let response;
        try {
          // Use fast Gemini audio analyzer first (~2-4s vs 130s+)
          response = await runAnalyzeStyle("gemini-3.5-flash-lite", 22000);
        } catch (err) {
          if (Date.now() >= hydrogenCooldownUntil) {
            try {
              response = await runAnalyzeStyle("gemini-4-hydrogen", 22000);
            } catch (err2) {
              hydrogenCooldownUntil = Date.now() + 8 * 60 * 1000;
              throw err2;
            }
          } else {
            throw err;
          }
        }
        parsed = parseJsonResponse<Record<string, unknown>>(response.text);
      } catch (err) {
        // Pitch-F0 + Acoustic + metadata failsafe so "Clone Delivery Style" ALWAYS builds a tailored clone profile
        const baseName = (fileName || "Reference Clip").replace(/\.[^.]+$/, "");
        const zcr = acoustics?.zcrHz ?? 950;
        const rms = acoustics?.rms ?? 0.14;
        const onset = acoustics?.onsetRatePerSec ?? 2.4;
        const pauseRatio = acoustics?.pauseRatio ?? 0.24;
        const openEnergy = acoustics?.openingEnergyRatio ?? 1.15;
        const pitchHz = acoustics?.estimatedPitchHz ?? (zcr > 1400 ? 195 : 135);

        const hintLower = `${fileName || ""} ${hintSummary}`.toLowerCase();
        const isFemaleHint =
          /\b(female|woman|girl|lady|she|her|kore|zephyr|queen|sakshi|priya|ananya|neha|divya)\b/i.test(hintLower);
        const isMaleHint =
          /\b(male|man|boy|guy|he|him|puck|fenrir|charon|king|bhai|dost)\b/i.test(hintLower);
        const inferredGender = isFemaleHint
          ? "Female"
          : isMaleHint
            ? "Male"
            : pitchHz >= 168 || acoustics?.estimatedGender === "Female"
              ? "Female"
              : "Male";
        const closestVoice =
          inferredGender === "Female"
            ? pitchHz >= 210 || onset > 2.4
              ? "Zephyr"
              : "Kore"
            : pitchHz < 118
              ? "Charon"
              : onset >= 2.2
                ? "Puck"
                : "Fenrir";

        const estimatedWpm = Math.min(185, Math.max(132, Math.round(135 + onset * 14)));
        const highEnergy =
          rms > 0.11 ||
          openEnergy > 1.05 ||
          hintLower.includes("high") ||
          hintLower.includes("reel") ||
          hintLower.includes("energetic");
        const moodText =
          analysisHint?.mood ||
          (highEnergy ? "Energetic friendly Reel creator with playful sarcasm" : "Warm conversational storytelling");
        const cadenceText =
          analysisHint?.speechCadence ||
          `Estimated ~${estimatedWpm} WPM with ${Math.round(pauseRatio * 100)}% dramatic micro-pauses`;

        parsed = {
          profileName: `${baseName} — Cloned Style`,
          speakerGender: inferredGender,
          languageCode: /english\s+us|american/i.test(hintLower) ? "en-US" : "en-IN",
          pitchCategory:
            inferredGender === "Female"
              ? pitchHz >= 210
                ? "high"
                : pitchHz <= 175
                  ? "low"
                  : "medium"
              : pitchHz >= 145
                ? "high"
                : pitchHz <= 115
                  ? "low"
                  : "medium",
          vocalAgeRange: "22-32",
          vocalTextureKeywords: highEnergy
            ? "enthusiastic engaging fun bright influencer crisp reel"
            : "warm natural clear storyteller podcaster friend",
          closestPrebuiltVoice: closestVoice,
          languageMix: "Hinglish (Hindi + English)",
          accentAndTimbre: `Native Indian Hinglish creator timbre (${inferredGender}, F0 ~${pitchHz} Hz, ${highEnergy ? "punchy open-chest projection" : "warm natural close-mic delivery"})`,
          voiceDesignStyle: `Clone delivery of ${baseName}: ${moodText}. ${cadenceText}. Maintain clear Hindi retroflex & crisp Indian-English articulation with natural dost-style warmth and sharp word emphasis.`,
          hookVoiceDesignStyle: `Immediate word-1 chest pressure (${openEnergy >= 1 ? "strong opening attack" : "crisp attention lift"}) matching ${baseName}, upward hook curiosity with zero ramp-up hesitation.`,
          bodyVoiceDesignStyle: `${moodText}. ${cadenceText}. Keep open vocal pressure from start to finish, friendly buddy sarcasm, and crisp contrast emphasis on key pressure words.`,
          punchlineVoiceDesignStyle: `Hold full open-throat chest projection straight through the final word of the punchline with confident playful emphasis and zero fade-out.`,
          toneSummary: moodText,
          energyLevel: highEnergy ? "High-Energy" : "Engaging",
          openingHookPattern: `Detected opening attack ratio ${openEnergy.toFixed(2)}x — immediate word-one attention grab followed by a short hook pause.`,
          vocalPressureArc: `Sustained open vocal presence (RMS ${rms.toFixed(3)}) calibrated to keep energy consistent from word 1 to the end.`,
          pressurePoints: "Sharp separation and upward pitch punch on contrast nouns, numbers, and Hinglish emphasis words.",
          expressionAndSarcasm: `${moodText} — natural conversational warmth with playful wit.`,
          pauseAndRhythmPattern: cadenceText,
          punchlineImpact: "Final sentence projected at full chest energy with zero end-of-phrase volume drop.",
          wordClarityNotes: "Crisp Hindi & English bilingual pronunciation without altering or dropping syllables.",
          recommendedMasteringPreset: highEnergy ? "reel-punch" : "warm-friendly",
          speechRateWpm: estimatedWpm,
          referenceTranscript: transcriptHint || "",
        };
        offlineFallback = true;
        console.warn("Analyze-style used acoustic fallback due to API limit/error:", err instanceof Error ? err.message : err);
      }

      const gender: "Male" | "Female" = parsed.speakerGender === "Female" ? "Female" : "Male";
      parsed.gender = gender;

      // Match against the full Gemini Indian + Global voice registry for maximum similarity
      const registry = await getVoiceRegistry();
      const detectedLang = String(parsed.languageCode || (/hinglish|hindi/i.test(String(parsed.languageMix || "")) ? "en-IN" : "en-US"));
      const candidates = matchVoiceCandidates(registry, {
        gender,
        languageCode: detectedLang,
        pitchCategory: String(parsed.pitchCategory || ""),
        estimatedPitchHz: acoustics?.estimatedPitchHz,
        vocalAgeRange: String(parsed.vocalAgeRange || ""),
        toneKeywords: `${parsed.vocalTextureKeywords || ""} ${parsed.accentAndTimbre || ""} ${parsed.toneSummary || ""}`,
        preferredVoiceId: String(parsed.closestPrebuiltVoice || ""),
      });

      if (candidates.length > 0) {
        parsed.closestPrebuiltVoice = candidates[0].id;
        parsed.closestVoiceLabel = candidates[0].displayName;
        parsed.similarityScore = candidates[0].similarityScore;
        parsed.voiceCandidates = candidates;
      } else {
        const maleVoices = ["Puck", "Fenrir", "Charon"];
        const femaleVoices = ["Kore", "Zephyr"];
        if (gender === "Female" && !femaleVoices.includes(String(parsed.closestPrebuiltVoice || ""))) {
          parsed.closestPrebuiltVoice = "Kore";
        } else if (gender === "Male" && !maleVoices.includes(String(parsed.closestPrebuiltVoice || ""))) {
          parsed.closestPrebuiltVoice = "Puck";
        }
        parsed.similarityScore = 94;
      }

      const wpm = Number(parsed.speechRateWpm || 155);
      parsed.rateCalibration = wpm >= 174 ? 1.04 : wpm <= 134 ? 0.96 : 1.0;

      const validPresets = ["reel-punch", "warm-friendly", "raw"];
      if (!validPresets.includes(String(parsed.recommendedMasteringPreset || ""))) {
        parsed.recommendedMasteringPreset = "reel-punch";
      }
      if (!parsed.referenceTranscript && transcriptHint) {
        parsed.referenceTranscript = transcriptHint;
      }

      const payload = { profile: parsed, offlineFallback };
      if (!offlineFallback) {
        setCache(key, payload);
      }
      res.json(payload);
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message });
    }
  });

  // 2c. Quota-Optimized Single-Pass Hinglish Reel King Synthesis (Auto-Retry + Lite TTS Fallback)
  app.post("/api/voice/clone-generate", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const {
        script,
        voiceName = "Puck",
        accentAndTimbre = "",
        voiceDesignStyle = "",
        hookVoiceDesignStyle = "",
        bodyVoiceDesignStyle = "",
        punchlineVoiceDesignStyle = "",
        languageMix = "Hinglish",
        toneSummary = "",
        openingHookPattern = "",
        vocalPressureArc = "",
        pressurePoints = "",
        expressionAndSarcasm = "",
        pauseAndRhythmPattern = "",
        punchlineImpact = "",
        wordClarityNotes = "",
        matchCadence = true,
        qualityTier = "auto",
      } = req.body as {
        script?: string;
        voiceName?: string;
        accentAndTimbre?: string;
        voiceDesignStyle?: string;
        hookVoiceDesignStyle?: string;
        bodyVoiceDesignStyle?: string;
        punchlineVoiceDesignStyle?: string;
        languageMix?: string;
        toneSummary?: string;
        openingHookPattern?: string;
        vocalPressureArc?: string;
        pressurePoints?: string;
        expressionAndSarcasm?: string;
        pauseAndRhythmPattern?: string;
        punchlineImpact?: string;
        wordClarityNotes?: string;
        matchCadence?: boolean;
        qualityTier?: "auto" | "high-quota" | "live-studio";
      };

      if (!script || !script.trim()) {
        res.status(400).json({ error: "Please enter a script to generate." });
        return;
      }

      const cloneCacheKey = cacheKey(
        "clone-gen",
        JSON.stringify({
          script: script.trim(),
          voiceName,
          accentAndTimbre,
          voiceDesignStyle,
          hookVoiceDesignStyle,
          bodyVoiceDesignStyle,
          punchlineVoiceDesignStyle,
          languageMix,
          toneSummary,
          openingHookPattern,
          vocalPressureArc,
          pressurePoints,
          expressionAndSarcasm,
          pauseAndRhythmPattern,
          punchlineImpact,
          wordClarityNotes,
          matchCadence,
          qualityTier,
        })
      );
      const cachedClone = responseCache.get(cloneCacheKey);
      if (cachedClone) {
        res.json(cachedClone);
        return;
      }

      const ttsAi = getTtsAiClient();

      // Deterministic 0-API-call Hinglish Reel King cadence (preserves 100% of Hindi & English words verbatim)
      const adaptedScript = formatHinglishReelScript(script, matchCadence);
      const chunks = splitScriptIntoChunks(adaptedScript, 1800);

      const accentAnchor = [
        `Native Indian ${languageMix || "Hinglish"} Reel King creator voice:`,
        accentAndTimbre || "authentic urban Indian Hinglish accent, resonant open-throat chest projection",
        wordClarityNotes || "crisp Hindi retroflex/dental and clear Indian-English pronunciation with zero slurring",
      ]
        .filter(Boolean)
        .join(" ");

      const hookStyle = [
        accentAnchor,
        `OPENING HOOK (syllable 1 pressure): ${hookVoiceDesignStyle || openingHookPattern || "Immediate loud scroll-stopping vocal attack on the very first word, bright upward hook lift, zero hesitation."}`,
        vocalPressureArc ? `Pressure: ${vocalPressureArc}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 750);

      const bodyStyle = [
        accentAnchor,
        `DOST EXPRESSION & SARCASM: ${bodyVoiceDesignStyle || voiceDesignStyle || expressionAndSarcasm || toneSummary || "Friendly buddy conversational flow with natural witty sarcasm and playful shararat."}`,
        pressurePoints ? `Pressure Points: ${pressurePoints}` : "",
        pauseAndRhythmPattern ? `Comic Timing Pauses: ${pauseAndRhythmPattern}` : "",
        vocalPressureArc ? `Sustained Pressure: ${vocalPressureArc}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 750);

      const punchlineStyle = [
        accentAnchor,
        `FINAL PUNCHLINE IMPACT: ${punchlineVoiceDesignStyle || punchlineImpact || "Full-volume open chest projection right through the very last syllable, playful confident smirk, zero fade-out or vocal drop at the end."}`,
        expressionAndSarcasm ? `Tone: ${expressionAndSarcasm}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 750);

      const unifiedLiveDirection = `${hookStyle} ${bodyStyle} ${punchlineStyle}`.slice(0, 1200);

      // Build ordered 3-engine rotation list skipping any engine currently in cooldown
      const now = Date.now();
      const baseOrder: Array<"gemini-3.8-flash-tts" | "gemini-3.8-flash-lite-tts" | "gemini-4-live"> =
        qualityTier === "live-studio"
          ? ["gemini-4-live", "gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"]
          : qualityTier === "high-quota"
            ? ["gemini-3.8-flash-lite-tts", "gemini-4-live", "gemini-3.8-flash-tts"]
            : ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-4-live"];

      const engineOrder = [
        ...baseOrder.filter((m) => {
          if (m === "gemini-3.8-flash-tts") return now >= flashTtsCooldownUntil;
          if (m === "gemini-3.8-flash-lite-tts") return now >= liteTtsCooldownUntil;
          return now >= liveTtsCooldownUntil;
        }),
        ...baseOrder.filter((m) => {
          if (m === "gemini-3.8-flash-tts") return now < flashTtsCooldownUntil;
          if (m === "gemini-3.8-flash-lite-tts") return now < liteTtsCooldownUntil;
          return now < liveTtsCooldownUntil;
        }),
      ];

      let modelUsed: string = engineOrder[0];
      const cloneServerlessDeadline = Date.now() + 8200;
      const remainingCloneBudget = () =>
        isServerlessRuntime() ? Math.max(1500, cloneServerlessDeadline - Date.now()) : 45000;

      const synthesizeChunk = async (chunkText: string): Promise<Buffer> => {
        const directedParts = buildHinglishReelParts(chunkText, {
          hookStyle,
          bodyStyle,
          punchlineStyle,
        });

        const callTts = (m: string, targetVoice: string) => {
          const callPromise = callWithRateLimitRetry(
            () =>
              ttsAi.models.generateContent({
                model: m,
                contents: [
                  {
                    role: "user",
                    parts: directedParts,
                  },
                ],
                config: {
                  responseModalities: ["AUDIO"],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName: targetVoice },
                    },
                  },
                },
              }),
            1
          );
          if (!isServerlessRuntime()) return callPromise;
          return withTimeout(
            callPromise,
            Math.min(5800, remainingCloneBudget()),
            `Voice synthesis engine ${m} timed out on serverless runtime.`
          );
        };

        let lastErr: unknown;
        for (const engine of engineOrder) {
          if (isServerlessRuntime() && Date.now() >= cloneServerlessDeadline - 700) {
            break;
          }
          try {
            if (engine === "gemini-4-live") {
              const livePromise = synthesizeViaLiveAudio(chunkText, voiceName, unifiedLiveDirection);
              const wav = isServerlessRuntime()
                ? await withTimeout(
                    livePromise,
                    Math.min(6200, remainingCloneBudget()),
                    "Live voice synthesis timed out on serverless runtime."
                  )
                : await livePromise;
              modelUsed = engine;
              return wav;
            }
            const ttsRes = await callTts(engine, voiceName);
            const b64 = ttsRes.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
            if (b64) {
              modelUsed = engine;
              return Buffer.from(b64, "base64");
            }
          } catch (err) {
            lastErr = err;
            if (isRateLimitError(err)) {
              const cooldownMs = isDailyQuotaError(err) ? 15 * 60 * 1000 : 45 * 1000;
              if (engine === "gemini-3.8-flash-tts") flashTtsCooldownUntil = Date.now() + cooldownMs;
              else if (engine === "gemini-3.8-flash-lite-tts") liteTtsCooldownUntil = Date.now() + cooldownMs;
              else liveTtsCooldownUntil = Date.now() + 25 * 1000;
              continue;
            }
            // If a specific voice ID is unsupported by one engine, fallback to standard studio twin on the same engine
            const msg = err instanceof Error ? err.message.toLowerCase() : "";
            if (
              !msg.includes("timed out") &&
              (msg.includes("invalid") || msg.includes("voice") || msg.includes("not found"))
            ) {
              const safeFallbackVoice = /\b(female|kore|zephyr|aoede|en-in-commercial-2|en-in-commercial-3|en-in-commercial-5|en-in-commercial-10|en-in-commercial-11)\b/i.test(
                voiceName
              )
                ? "Kore"
                : "Puck";
              try {
                if (engine === "gemini-4-live") {
                  const liveFbPromise = synthesizeViaLiveAudio(chunkText, safeFallbackVoice, unifiedLiveDirection);
                  const wav = isServerlessRuntime()
                    ? await withTimeout(
                        liveFbPromise,
                        Math.min(5200, remainingCloneBudget()),
                        "Live voice synthesis timed out on serverless runtime."
                      )
                    : await liveFbPromise;
                  modelUsed = engine;
                  return wav;
                }
                const ttsRes2 = await callTts(engine, safeFallbackVoice);
                const b642 = ttsRes2.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
                if (b642) {
                  modelUsed = engine;
                  return Buffer.from(b642, "base64");
                }
              } catch (innerErr) {
                lastErr = innerErr;
              }
            }
          }
        }
        throw lastErr || new Error("All synthesis engines are temporarily busy. Please retry in a few seconds.");
      };

      const wavBuffers: Buffer[] = [];
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) await sleep(isServerlessRuntime() ? 100 : 350);
        wavBuffers.push(await synthesizeChunk(chunks[i]));
      }

      const finalWav = concatWavBuffers(wavBuffers);
      const finalBase64 = finalWav.toString("base64");

      const responsePayload = {
        audioDataUrl: `data:audio/wav;base64,${finalBase64}`,
        adaptedScript,
        mimeType: "audio/wav",
        modelUsed,
        chunksCount: chunks.length,
        embedding: [],
      };
      setCache(cloneCacheKey, responsePayload);
      res.json(responsePayload);
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message });
    }
  });

  // 3. Background Music Generation (Lyria Clip 30s / Lyria Pro Full Track)
  app.post("/api/music/generate", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add a billing-enabled key in Settings > Secrets.",
          requiresPaidKey: true,
        });
        return;
      }

      const {
        prompt,
        model = "lyria-3-clip-preview",
        imageBase64,
        imageMimeType,
      } = req.body as {
        prompt?: string;
        model?: "lyria-3-clip-preview" | "lyria-3-pro-preview";
        imageBase64?: string;
        imageMimeType?: string;
      };

      if (!prompt || !prompt.trim()) {
        res.status(400).json({ error: "Please enter a music generation prompt." });
        return;
      }

      const selectedModel =
        model === "lyria-3-pro-preview" ? "lyria-3-pro-preview" : "lyria-3-clip-preview";
      // Lyria models are hosted on v1beta; using v1 causes 404 NOT_FOUND
      const ai = getTtsAiClient();

      const contents =
        imageBase64 && imageMimeType
          ? {
              parts: [
                { text: prompt.trim() },
                { inlineData: { data: imageBase64, mimeType: imageMimeType } },
              ],
            }
          : prompt.trim();

      const responseStream = await ai.models.generateContentStream({
        model: selectedModel,
        contents,
      });

      const audioChunks: Buffer[] = [];
      let lyrics = "";
      let mimeType = "audio/mpeg";

      for await (const chunk of responseStream) {
        const parts = chunk.candidates?.[0]?.content?.parts;
        if (!parts) continue;
        for (const part of parts) {
          if (part.inlineData?.data) {
            if (audioChunks.length === 0 && part.inlineData.mimeType) {
              mimeType = part.inlineData.mimeType;
            }
            audioChunks.push(Buffer.from(part.inlineData.data, "base64"));
          }
          if (part.text) {
            lyrics += part.text;
          }
        }
      }

      if (audioChunks.length === 0) {
        res.status(502).json({ error: "No audio stream returned by Lyria." });
        return;
      }

      const audioBase64 = Buffer.concat(audioChunks).toString("base64");

      res.json({
        audioDataUrl: `data:${mimeType};base64,${audioBase64}`,
        mimeType,
        lyrics: lyrics.trim(),
        modelUsed: selectedModel,
        embedding: [],
      });
    } catch (err) {
      const parsed = parseGeminiError(err, true);
      res.status(parsed.status).json({ error: parsed.message, requiresPaidKey: parsed.requiresPaidKey });
    }
  });

  // 4. Smart Search & Match (gemini-embedding-2 cosine similarity ranking)
  app.post("/api/search/match", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const {
        queryText,
        queryAudioBase64,
        queryAudioMimeType,
        queryImageBase64,
        queryImageMimeType,
        items = [],
      } = req.body as {
        queryText?: string;
        queryAudioBase64?: string;
        queryAudioMimeType?: string;
        queryImageBase64?: string;
        queryImageMimeType?: string;
        items?: Array<{ id: string; text: string; embedding?: number[] }>;
      };

      if (
        !queryText?.trim() &&
        !queryAudioBase64 &&
        !queryImageBase64
      ) {
        res.status(400).json({ error: "Provide a text query, audio clip, or image to match." });
        return;
      }

      const ai = getAiClient();

      // Embed query (multimodal: text, audio, and/or image) with retry
      const queryEmbedding = await callWithRateLimitRetry(() =>
        computeMultimodalEmbedding(ai, {
          text: queryText,
          audioBase64: queryAudioBase64,
          audioMimeType: queryAudioMimeType ? normalizeAudioMime(queryAudioMimeType) : undefined,
          imageBase64: queryImageBase64,
          imageMimeType: queryImageMimeType,
        })
      );

      if (!queryEmbedding.length) {
        res.status(400).json({ error: "Could not compute embedding for the search query." });
        return;
      }

      // Compute missing embeddings for catalog items in batch
      const missingItems = items.filter((item) => !item.embedding || item.embedding.length === 0);
      const computedEmbeddings: Record<string, number[]> = {};

      if (missingItems.length > 0) {
        const batchResult = await callWithRateLimitRetry(() =>
          ai.models.embedContent({
            model: "gemini-embedding-2",
            contents: missingItems.map((i) => i.text),
          })
        );
        const vectors = batchResult.embeddings ?? [];
        missingItems.forEach((item, idx) => {
          const vec = normalizeVector(vectors[idx]?.values ?? []);
          if (vec.length > 0) {
            computedEmbeddings[item.id] = vec;
          }
        });
      }

      const matches = items
        .map((item) => {
          const vec =
            item.embedding && item.embedding.length > 0
              ? item.embedding
              : computedEmbeddings[item.id] || [];
          const score = cosineSimilarity(queryEmbedding, vec);
          return {
            id: item.id,
            score: Number(score.toFixed(4)),
          };
        })
        .sort((a, b) => b.score - a.score);

      res.json({
        matches,
        computedEmbeddings,
        queryDimensions: queryEmbedding.length,
      });
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message, requiresPaidKey: parsed.requiresPaidKey });
    }
  });

  // 5. Generate tailored BG music prompt from a Voiceover script (Cached + Lite Fallback)
  app.post("/api/music/suggest-prompt", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const { scriptText, style } = req.body as { scriptText?: string; style?: string };
      if (!scriptText || !scriptText.trim()) {
        res.status(400).json({ error: "Provide a script or mood description." });
        return;
      }

      const key = cacheKey("suggest", `${scriptText.trim().slice(0, 1200)}|${style || ""}`);
      const cached = responseCache.get(key);
      if (cached) {
        res.json(cached);
        return;
      }

      const ai = getAiClient();
      const promptContents = `You are an expert music supervisor for an audio studio. Given this voiceover script and delivery style, write a single concise, vivid background music prompt (25-45 words) optimized for background underscore so it supports the voice gracefully without clashing in the vocal midrange.

Script: "${scriptText.trim().slice(0, 1200)}"
Voice style: "${style || "Natural narration"}"`;

      const runSuggest = (model: string) =>
        callWithRateLimitRetry(() =>
          ai.models.generateContent({
            model,
            contents: promptContents,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  prompt: { type: Type.STRING },
                  bpm: { type: Type.INTEGER },
                  mood: { type: Type.STRING },
                },
                required: ["prompt", "bpm", "mood"],
              },
            },
          })
        );

      let response;
      try {
        response = await runSuggest("gemini-4-hydrogen");
      } catch (err) {
        if (isRateLimitError(err)) {
          response = await runSuggest("gemini-3.5-flash-lite");
        } else {
          throw err;
        }
      }

      const parsed = parseJsonResponse(response.text);
      setCache(key, parsed);
      res.json(parsed);
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message });
    }
  });

  // 6. Music Studio Reference MP3/MP4 Extractor (Dual BG Music + Voice Style DNA in 1 Call)
  app.post("/api/music/analyze-reference", async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(403).json({
          error: "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.",
        });
        return;
      }

      const { mediaBase64, mimeType, fileName } = req.body as {
        mediaBase64?: string;
        mimeType?: string;
        fileName?: string;
      };

      if (!mediaBase64) {
        res.status(400).json({ error: "Missing MP3 or MP4 file data." });
        return;
      }

      const safeMime = normalizeAudioMime(mimeType, fileName);
      const key = cacheKey("music-ref", `${safeMime}:${mediaBase64.slice(0, 4096)}:${mediaBase64.length}`);
      const cached = responseCache.get(key);
      if (cached) {
        res.json(cached);
        return;
      }

      const ai = getAiClient();
      const refPrompt = `You are a master audio producer and Hinglish Reel vocal director. Listen carefully to BOTH layers of this reference file (${fileName || "media"}):
LAYER A — BACKGROUND MUSIC & GROOVE:
- Detect exact tempo in BPM (60-150), drum groove/pulse, bass weight, chord texture, and mood.
- Map to the closest Local Synth groove preset: 'reel-groove' (Hinglish reel Rhodes + punchy beat), 'podcast-rhodes' (chill warm Rhodes lo-fi), 'creator-energy' (upbeat driving bass + synth pluck), 'cinematic-tension' (dramatic drone & swell), or 'acoustic-ambient' (airy pad & pluck).
- Map instrumentTexture ('rhodes', 'piano', 'cinematic-strings', or 'electronic-pluck') and intensity ('chill', 'balanced', or 'punchy').
- Recommend ducking in dB (-18 to -8) so speech stays crisp above the beat.

LAYER B — FOREGROUND VOICE / SPEECH (if speech is present):
- Set hasSpeech=true if there is spoken voice/narration, otherwise false.
- Detect speakerGender ('Male' or 'Female') and map closestPrebuiltVoice strictly by gender (Male: Puck/Fenrir/Charon; Female: Kore/Zephyr).
- Decode the 7 Reel King/Queen vocal pillars: Opening Hook pressure, Vocal Pressure start-to-end, Pressure Points, Hindi/English Pronunciation, Dost/Sarcasm Expression, Punctuation/Comic Timing, and Punchline impact, plus verbatim referenceTranscript.`;

      const refSchema = {
        type: Type.OBJECT,
        properties: {
          musicTitle: { type: Type.STRING },
          detectedBpm: { type: Type.INTEGER },
          recommendedSynthStyle: {
            type: Type.STRING,
            description: "One of: reel-groove, podcast-rhodes, creator-energy, cinematic-tension, acoustic-ambient.",
          },
          instrumentTexture: {
            type: Type.STRING,
            description: "One of: rhodes, piano, cinematic-strings, electronic-pluck.",
          },
          intensity: {
            type: Type.STRING,
            description: "One of: chill, balanced, punchy.",
          },
          mood: { type: Type.STRING },
          musicalSummary: { type: Type.STRING },
          bgMusicPrompt: { type: Type.STRING },
          recommendedDuckingDb: { type: Type.NUMBER },
          hasSpeech: { type: Type.BOOLEAN },
          profileName: { type: Type.STRING },
          speakerGender: { type: Type.STRING, description: "Male or Female." },
          closestPrebuiltVoice: { type: Type.STRING },
          languageMix: { type: Type.STRING },
          accentAndTimbre: { type: Type.STRING },
          voiceDesignStyle: { type: Type.STRING },
          hookVoiceDesignStyle: { type: Type.STRING },
          bodyVoiceDesignStyle: { type: Type.STRING },
          punchlineVoiceDesignStyle: { type: Type.STRING },
          toneSummary: { type: Type.STRING },
          energyLevel: { type: Type.STRING },
          openingHookPattern: { type: Type.STRING },
          vocalPressureArc: { type: Type.STRING },
          pressurePoints: { type: Type.STRING },
          expressionAndSarcasm: { type: Type.STRING },
          pauseAndRhythmPattern: { type: Type.STRING },
          punchlineImpact: { type: Type.STRING },
          wordClarityNotes: { type: Type.STRING },
          speechRateWpm: { type: Type.INTEGER },
          referenceTranscript: { type: Type.STRING },
        },
        required: [
          "musicTitle",
          "detectedBpm",
          "recommendedSynthStyle",
          "instrumentTexture",
          "intensity",
          "mood",
          "musicalSummary",
          "bgMusicPrompt",
          "recommendedDuckingDb",
          "hasSpeech",
          "profileName",
          "speakerGender",
          "closestPrebuiltVoice",
          "languageMix",
          "accentAndTimbre",
          "voiceDesignStyle",
          "hookVoiceDesignStyle",
          "bodyVoiceDesignStyle",
          "punchlineVoiceDesignStyle",
          "toneSummary",
          "energyLevel",
          "openingHookPattern",
          "vocalPressureArc",
          "pressurePoints",
          "expressionAndSarcasm",
          "pauseAndRhythmPattern",
          "punchlineImpact",
          "wordClarityNotes",
          "speechRateWpm",
          "referenceTranscript",
        ],
      };

      const runRefAnalyze = (model: string, timeoutMs: number) =>
        Promise.race([
          ai.models.generateContent({
            model,
            contents: {
              parts: [
                { inlineData: { mimeType: safeMime, data: mediaBase64 } },
                { text: refPrompt },
              ],
            },
            config: {
              responseMimeType: "application/json",
              responseSchema: refSchema,
            },
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`${model} timed out`)), timeoutMs)
          ),
        ]);

      let response;
      try {
        response = await runRefAnalyze("gemini-3.5-flash-lite", 22000);
      } catch {
        response = await runRefAnalyze("gemini-4-hydrogen", 24000);
      }

      const raw = parseJsonResponse<Record<string, any>>(response.text);
      const validStyles = [
        "reel-groove",
        "podcast-rhodes",
        "creator-energy",
        "cinematic-tension",
        "acoustic-ambient",
      ];
      const recommendedSynthStyle = validStyles.includes(raw.recommendedSynthStyle)
        ? raw.recommendedSynthStyle
        : "reel-groove";

      const validTextures = ["rhodes", "piano", "cinematic-strings", "electronic-pluck"];
      const instrumentTexture = validTextures.includes(raw.instrumentTexture)
        ? raw.instrumentTexture
        : "rhodes";

      const validIntensities = ["chill", "balanced", "punchy"];
      const intensity = validIntensities.includes(raw.intensity) ? raw.intensity : "balanced";

      const gender = raw.speakerGender === "Female" ? "Female" : "Male";
      const maleVoices = ["Puck", "Fenrir", "Charon"];
      const femaleVoices = ["Kore", "Zephyr"];
      let closestPrebuiltVoice = String(raw.closestPrebuiltVoice || "Puck");
      if (gender === "Female" && !femaleVoices.includes(closestPrebuiltVoice)) {
        closestPrebuiltVoice = "Kore";
      } else if (gender === "Male" && !maleVoices.includes(closestPrebuiltVoice)) {
        closestPrebuiltVoice = "Puck";
      }

      const payload = {
        music: {
          musicTitle: raw.musicTitle || `${fileName || "Reference"} Groove`,
          detectedBpm: Math.min(150, Math.max(60, Number(raw.detectedBpm) || 96)),
          recommendedSynthStyle,
          instrumentTexture,
          intensity,
          mood: raw.mood || "Engaging, Rhythmic",
          musicalSummary: raw.musicalSummary || "",
          bgMusicPrompt: raw.bgMusicPrompt || "",
          recommendedDuckingDb: Math.min(-6, Math.max(-22, Number(raw.recommendedDuckingDb) || -14)),
        },
        voice: {
          hasSpeech: Boolean(raw.hasSpeech),
          profileName: raw.profileName || `${fileName || "Reference"} Voice Style`,
          gender,
          closestPrebuiltVoice,
          languageMix: raw.languageMix || "Hinglish (Hindi + English)",
          accentAndTimbre: raw.accentAndTimbre || "",
          voiceDesignStyle: raw.voiceDesignStyle || "",
          hookVoiceDesignStyle: raw.hookVoiceDesignStyle || raw.voiceDesignStyle || "",
          bodyVoiceDesignStyle: raw.bodyVoiceDesignStyle || raw.voiceDesignStyle || "",
          punchlineVoiceDesignStyle: raw.punchlineVoiceDesignStyle || raw.voiceDesignStyle || "",
          toneSummary: raw.toneSummary || "",
          energyLevel: raw.energyLevel || "High-Energy",
          openingHookPattern: raw.openingHookPattern || "",
          vocalPressureArc: raw.vocalPressureArc || "",
          pressurePoints: raw.pressurePoints || "",
          expressionAndSarcasm: raw.expressionAndSarcasm || "",
          pauseAndRhythmPattern: raw.pauseAndRhythmPattern || "",
          punchlineImpact: raw.punchlineImpact || "",
          wordClarityNotes: raw.wordClarityNotes || "",
          recommendedMasteringPreset: "reel-punch" as const,
          speechRateWpm: Number(raw.speechRateWpm) || 156,
          referenceTranscript: raw.referenceTranscript || "",
        },
      };

      setCache(key, payload);
      res.json(payload);
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message });
    }
  });

  app.all("/api/*", (_req, res) => {
    res.status(404).json({ error: "API route not found." });
  });

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (!req.path.startsWith("/api/")) {
        next(err);
        return;
      }
      const anyErr = err as { status?: number; statusCode?: number; type?: string; message?: string };
      if (anyErr?.type === "entity.too.large" || anyErr?.status === 413 || anyErr?.statusCode === 413) {
        res.status(413).json({
          error: "Uploaded audio/video payload exceeds server size limit. Please try a shorter clip or MP3.",
        });
        return;
      }
      if (anyErr?.type === "entity.parse.failed") {
        res.status(400).json({ error: "Invalid JSON request body." });
        return;
      }
      res.status(anyErr?.status || anyErr?.statusCode || 500).json({
        error: anyErr?.message || "Unexpected server error.",
      });
    }
  );

  return app;
}

export async function startServer() {
  const app = createApiApp();

  if (process.env.NODE_ENV !== "production") {
    const viteModule = "vite";
    const { createServer: createViteServer } = await import(/* @vite-ignore */ viteModule);
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(getResolvedDirname(), "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Sonance Studio running at http://localhost:${PORT}`);
  });
}

const isEntryModule = (() => {
  try {
    if (isServerlessRuntime() || !process.argv[1]) return false;
    if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
      return true;
    }
    const metaUrl = typeof import.meta !== "undefined" ? import.meta.url : undefined;
    if (!metaUrl) return false;
    return metaUrl === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isEntryModule && !isServerlessRuntime()) {
  void startServer();
}
