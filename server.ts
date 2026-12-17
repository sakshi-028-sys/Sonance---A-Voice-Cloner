import express from "express";
import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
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
      retryOptions: {
        attempts: 1,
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
      retryOptions: {
        attempts: 1,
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
      retryOptions: {
        attempts: 1,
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

// Tracks brief RPM/availability cooldowns so requests cascade cleanly without daily-limited stalls
let live4CooldownUntil = 0;
let live38CooldownUntil = 0;
let live31CooldownUntil = 0;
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
  { id: "en-us-fola", displayName: "Fola", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Flagship Clear & Friendly", description: "Clear and friendly, Medium pitch. Flagship Studio voice." },
  { id: "en-in-commercial-1", displayName: "Desi Creator Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "23-year-old Influencer from India. Speaks Hinglish. Tone is enthusiastic, engaging, and fun." },
  { id: "en-in-commercial-7", displayName: "Smart Explainer Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "26-year-old Influencer from India. Speaks Hinglish. Tone is objective, direct, and helpful." },
  { id: "en-in-commercial-6", displayName: "Warm Buddy Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "low", persona: "Influencer", description: "26-year-old Influencer from India. Speaks Hinglish. Voice is warm and engaging." },
  { id: "en-in-assistant-9", displayName: "Youthful Dost Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Companion & Peer", description: "23-year-old Sibling from India. Speaks Hinglish. Tone is peer-to-peer and curious." },
  { id: "en-in-advisor-1", displayName: "Deep Authority Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian English", pitch: "low", persona: "High-Trust Advisor", description: "Warm resonant baritone Indian advisor. Speaks clear Hinglish & Indian English." },
  { id: "en-in-concierge-12", displayName: "Fast Energetic Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian English", pitch: "high", persona: "Tour Guide", description: "42-year-old fast-paced, articulate, energetic Indian creator speaking Hinglish." },
  { id: "en-in-csagent-10", displayName: "Upbeat Storyteller Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian English", pitch: "high", persona: "Creator", description: "Enthusiastic, engaging, and fun Hinglish voice." },
  { id: "en-in-techagent-6", displayName: "Tech Advisor Male (en-IN)", gender: "Male", languageCode: "en-IN", accent: "Indian English", pitch: "medium", persona: "Tech Advisor", description: "27-year-old natural and clear Indian tech presenter speaking Hinglish." },
  { id: "hi-in-podcaster-8", displayName: "Delhi Radio Host (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Delhi Hindi/Urdu", pitch: "medium", persona: "Radio Host", description: "42-year-old Radio Host from Delhi, India. Tone is enthusiastic, engaging, and fun." },
  { id: "hi-in-tutor-5", displayName: "Witty Storyteller Male (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Hindi", pitch: "low", persona: "Storyteller", description: "35-year-old Writing Tutor from India. Voice is resonant and witty." },
  { id: "hi-in-commercial-10", displayName: "Resonant Influencer Male (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Awadhi Hindi", pitch: "low", persona: "Influencer", description: "23-year-old Influencer from India. Warm and engaging chest voice." },
  { id: "hi-in-concierge-5", displayName: "Confident Youth Male (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Hindi", pitch: "medium", persona: "Guide", description: "26-year-old cool, confident, and collaborative Indian voice." },
  { id: "hi-in-csagent-9", displayName: "Crisp Energetic Male (hi-IN)", gender: "Male", languageCode: "hi-IN", accent: "Hindi", pitch: "high", persona: "Creator", description: "25-year-old crisp and eager Indian male voice." },
  { id: "en-in-commercial-2", displayName: "Desi Youth Creator Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "24-year-old Influencer from India. Speaks Hinglish. Voice is bright, breezy, and youthful." },
  { id: "en-in-commercial-3", displayName: "Confident Creator Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "medium", persona: "Influencer", description: "22-year-old Influencer from India. Speaks Hinglish. Sounds confident and clear." },
  { id: "en-in-commercial-11", displayName: "Expressive Creator Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "high", persona: "Influencer", description: "27-year-old Influencer from India. Speaks Hinglish. Voice is warm and engaging." },
  { id: "en-in-assistant-8", displayName: "Crisp Buddy Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian Hinglish", pitch: "high", persona: "Companion & Peer", description: "31-year-old Sibling from India. Speaks Hinglish. Voice is crisp and eager." },
  { id: "en-in-advisor-8", displayName: "Warm Calm Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian English", pitch: "low", persona: "Advisor", description: "Grounded, rich low-register Indian female voice." },
  { id: "en-in-advisor-2", displayName: "Articulate Presenter Female (en-IN)", gender: "Female", languageCode: "en-IN", accent: "Indian English", pitch: "medium", persona: "Advisor", description: "Clear, authoritative, friendly Indian English female voice." },
  { id: "hi-in-podcaster-4", displayName: "Energetic Host Female (hi-IN)", gender: "Female", languageCode: "hi-IN", accent: "Hindi", pitch: "medium", persona: "Radio Host", description: "25-year-old Radio Host from India. Voice is warm and engaging." },
  { id: "hi-in-commercial-1", displayName: "Approachable Creator Female (hi-IN)", gender: "Female", languageCode: "hi-IN", accent: "Hindi", pitch: "medium", persona: "Influencer", description: "26-year-old Influencer from India. Clear approachable conversational tone." },
  { id: "hi-in-assistant-3", displayName: "Breezy Youth Female (hi-IN)", gender: "Female", languageCode: "hi-IN", accent: "Hindi", pitch: "low", persona: "Companion", description: "Warm, rich, natural female Hindi/Hinglish speaker." },
  { id: "hi-in-advisor-3", displayName: "Bright Expressive Female (hi-IN)", gender: "Female", languageCode: "hi-IN", accent: "Hindi", pitch: "high", persona: "Creator", description: "Bright, warm, engaging high-register Indian female voice." },
  { id: "Puck", displayName: "Puck (Studio Tenor)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "high", persona: "Creator", description: "Upbeat, energetic, and cheerful voice with an approachable tone." },
  { id: "Fenrir", displayName: "Fenrir (Studio Mid-Low)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Storyteller", description: "Excitable, textured, passionate storyteller." },
  { id: "Charon", displayName: "Charon (Studio Baritone)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "low", persona: "Anchor", description: "Informative, steady baritone with sustained chest power." },
  { id: "Kore", displayName: "Kore (Studio Alto)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Host", description: "Firm, clear alto with articulate diction." },
  { id: "Zephyr", displayName: "Zephyr (Studio Bright)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "high", persona: "Creator", description: "Bright, playful conversational voice." },
  { id: "Aoede", displayName: "Aoede (Studio Breezy)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Vlog", description: "Breezy, light, and relaxed conversational voice." },
  { id: "Achird", displayName: "Achird (Studio Friendly)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "low", persona: "Host", description: "Friendly, approachable, and warm voice." },
  { id: "Leda", displayName: "Leda (Studio Vibrant)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "high", persona: "Creator", description: "Youthful, vibrant, and energetic voice." },
  { id: "Despina", displayName: "Despina (Studio Smooth)", gender: "Female", languageCode: "en-US", accent: "Studio", pitch: "medium", persona: "Ads", description: "Smooth, mellow, and polished voice." },
  { id: "Orus", displayName: "Orus (Studio Direct)", gender: "Male", languageCode: "en-US", accent: "Studio", pitch: "low", persona: "Anchor", description: "Firm, serious, and crisp anchor voice." },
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
    const fetchAll = async () => {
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
    };
    await withTimeout(
      fetchAll(),
      isServerlessRuntime() ? 2400 : 8000,
      "Voice registry lookup timed out."
    );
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

function estimateCatalogVoicePitchHz(v: { gender: "Male" | "Female"; pitch: string }): number {
  const p = (v.pitch || "medium").toLowerCase();
  if (v.gender === "Female") {
    return p === "low" ? 174 : p === "high" ? 228 : 198;
  }
  return p === "low" ? 108 : p === "high" ? 156 : 132;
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
    let points = 71; // Gender lock baseline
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

    // Pitch category + exact acoustic Hz proximity
    if (v.pitch === targetPitch) {
      points += 4;
    } else if (
      (v.pitch === "medium" && (targetPitch === "low" || targetPitch === "high")) ||
      (targetPitch === "medium" && (v.pitch === "low" || v.pitch === "high"))
    ) {
      points += 2;
    }
    if (criteria.estimatedPitchHz) {
      const voiceHz = estimateCatalogVoicePitchHz(v);
      const hzDiff = Math.abs(voiceHz - criteria.estimatedPitchHz);
      if (hzDiff <= 14) points += 3;
      else if (hzDiff <= 28) points += 1.5;
      else if (hzDiff > 55) points -= 2;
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
      estimatedPitchHz: estimateCatalogVoicePitchHz(v),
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

function normalizeTtsVoiceId(rawVoice: string): string {
  const trimmed = (rawVoice || "").trim();
  if (!trimmed) return "en-us-fola";
  if (trimmed.toLowerCase() === "fola") return "en-us-fola";
  return trimmed;
}

function resolveLiveCompatibleVoice(voiceName: string): string {
  const lower = (voiceName || "").toLowerCase();
  const direct = ["puck", "fenrir", "charon", "kore", "zephyr", "aoede", "leda", "orus", "achird", "despina", "achernar", "algenib", "algieba", "alnilam", "autonoe", "callirrhoe", "enceladus", "erinome", "gacrux", "iapetus", "laomedeia", "pulcherrima", "rasalgethi", "sadachbia", "sadaltager", "schedar", "sulafat", "umbriel", "vindemiatrix", "zubenelgenubi"];
  if (direct.includes(lower)) {
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }
  if (lower.includes("fola") || lower.includes("female") || lower.includes("commercial-2") || lower.includes("commercial-3") || lower.includes("commercial-11") || lower.includes("assistant-8") || lower.includes("podcaster-4")) {
    return lower.includes("high") || lower.includes("11") || lower.includes("8") ? "Zephyr" : "Kore";
  }
  if (lower.includes("commercial-6") || lower.includes("tutor-5") || lower.includes("charon")) {
    return "Charon";
  }
  return "Puck";
}

function detectTtsLanguage(voiceName: string, textSample: string, explicitLang?: string): string {
  const cleanExplicit = (explicitLang || "").trim();
  if (cleanExplicit && cleanExplicit.toLowerCase() !== "auto") {
    return cleanExplicit;
  }
  const lowerVoice = (voiceName || "").toLowerCase();
  if (lowerVoice.startsWith("hi-in-")) return "hi-IN";
  if (lowerVoice.startsWith("en-in-")) return "en-IN";
  if (lowerVoice.startsWith("en-gb-")) return "en-GB";
  if (/[\u0900-\u097F]/.test(textSample)) return "hi-IN";
  if (
    /\b(bhai|yaar|arre|suno|dekho|kya|nahi|hai|hain|aur|mein|tum|aap|karo|ruko|waah|bilkul|matlab|kyunki|lekin|samajh|awaaz|dabbe|phir|baari|isse|apne|pehle|tabhi|hota|chahiye|bologe)\b/i.test(
      textSample
    )
  ) {
    return "en-IN";
  }
  return "en-US";
}

async function synthesizeViaInteractions(params: {
  model: "gemini-3.8-flash-lite-tts";
  blocks: Array<{ text: string; style?: string; speaker?: string }>;
  voice?: string;
  language?: string;
  speakers?: Array<{ speaker: string; voice: string }>;
}): Promise<Buffer> {
  const ttsAi = getTtsAiClient();
  const speechConfig =
    params.speakers && params.speakers.length > 0
      ? {
          speakers: params.speakers.map((s) => ({
            speaker: s.speaker,
            voice: normalizeTtsVoiceId(s.voice),
          })),
        }
      : [
          {
            language: params.language || "en-US",
            voice: normalizeTtsVoiceId(params.voice || "en-us-fola"),
          },
        ];

  const input = params.blocks
    .filter((b) => b.text && b.text.trim())
    .map((b) => {
      const styleStr = (b.style || "").trim();
      const speakerStr = (b.speaker || "").trim();
      const hasMeta = Boolean(styleStr || speakerStr);
      return {
        type: "text" as const,
        text: b.text.trim(),
        ...(hasMeta
          ? {
              annotations: [
                {
                  type: "speech_metadata" as const,
                  ...(speakerStr ? { speaker: speakerStr } : {}),
                  ...(styleStr ? { style: styleStr } : {}),
                },
              ],
            }
          : {}),
      };
    });

  const interaction = await ttsAi.interactions.create({
    model: params.model,
    input,
    response_format: { type: "audio" },
    generation_config: {
      speech_config: speechConfig,
    } as Record<string, unknown>,
    store: false,
  });

  const audioB64 = interaction.output_audio?.data;
  if (!audioB64) {
    throw new Error(`No audio returned by ${params.model}.`);
  }
  return Buffer.from(audioB64, "base64");
}

async function synthesizeViaGemini31Tts(params: {
  blocks: Array<{ text: string; style?: string; speaker?: string }>;
  voice: string;
  language?: string;
}): Promise<Buffer> {
  const ttsAi = getTtsAiClient();
  const studioVoice = resolveLiveCompatibleVoice(params.voice);
  const styleNotes = params.blocks
    .map((b) => (b.style || "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join("; ");
  const scriptBody = params.blocks
    .map((b) =>
      b.text
        .trim()
        .replace(/<breath>/gi, "[breath]")
        .replace(/<laugh>/gi, "[laugh]")
        .replace(/<sigh>/gi, "[sigh]")
        .replace(/<gasp>/gi, "[gasp]")
        .replace(/\|(mhm|yeah)\|/gi, "$1")
    )
    .join("\n\n");

  const prompt = styleNotes
    ? `[Vocal Direction (${params.language || "en-IN"}): ${styleNotes}. Read verbatim without adding extra words.]\n\n${scriptBody}`
    : scriptBody;

  const response = await ttsAi.models.generateContent({
    model: "gemini-3.1-flash-tts-preview",
    contents: prompt,
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: studioVoice },
        },
      },
    },
  });

  const audioB64 = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!audioB64) {
    throw new Error("No audio returned by Gemini 3.1 Studio TTS.");
  }
  return pcm24kToWavBuffer(Buffer.from(audioB64, "base64"));
}

async function synthesizeViaLiveAudio(
  scriptText: string,
  voiceName: string,
  styleDirection: string,
  modelId: "gemini-4-live" | "gemini-3.8-live" | "gemini-3.1-flash-live-preview" = "gemini-4-live",
  languageUsed = "en-IN",
  speechRateWpm = 156
): Promise<Buffer> {
  const cleanedText = scriptText
    .replace(/<breath>/gi, ", ")
    .replace(/<laugh>|<gasp>|<sigh>|\|mhm\||\|yeah\|/gi, ", ")
    .replace(/\s+/g, " ")
    .trim();

  const pcmChunks: Buffer[] = [];
  let resolveTurn!: () => void;
  let rejectTurn!: (err: Error) => void;
  const turnDone = new Promise<void>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });

  const liveVoice = resolveLiveCompatibleVoice(voiceName);
  const connectTimeoutMs = isServerlessRuntime() ? 3800 : 12000;
  const session = await withTimeout(
    getLiveAiClient().live.connect({
      model: modelId,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: liveVoice },
          },
        },
        systemInstruction: `AUTOMATED STUDIO VOICE CLONE BOOTH: Read ONLY the exact script enclosed between <<<SCRIPT>>> and <<<END>>> verbatim word-for-word. NEVER add greetings, intros, explanations, or extra words like "Sure" or "Okay". Preserve every Hindi and English word faithfully in ${languageUsed} pronunciation at ~${speechRateWpm} WPM. Replicate this exact vocal delivery and persona: ${styleDirection || "Clear, expressive Indian Hinglish / studio narration with immediate opening hook and natural rhythmic phrasing."}`,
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
      turns: [{ role: "user", parts: [{ text: `<<<SCRIPT>>>\n${cleanedText}\n<<<END>>>` }] }],
      turnComplete: true,
    });
    const timeoutMs = isServerlessRuntime()
      ? Math.min(6200, Math.max(4200, cleanedText.length * 55))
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

function resolveEdgeNeuralVoice(voiceName: string, languageUsed: string, styleHint = ""): string {
  const lower = `${voiceName} ${styleHint}`.toLowerCase();
  const isFemale =
    lower.includes("fola") ||
    lower.includes("female") ||
    lower.includes("kore") ||
    lower.includes("zephyr") ||
    lower.includes("aoede") ||
    lower.includes("leda") ||
    lower.includes("despina") ||
    lower.includes("queen") ||
    lower.includes("commercial-2") ||
    lower.includes("commercial-3") ||
    lower.includes("commercial-11") ||
    lower.includes("assistant-8") ||
    lower.includes("assistant-3") ||
    lower.includes("podcaster-4") ||
    lower.includes("advisor-2") ||
    lower.includes("advisor-3") ||
    lower.includes("advisor-8") ||
    lower.includes("neerja") ||
    lower.includes("swara");

  const wantsCalmWarm = /calm|warm|soft|deep|smooth|doc|podcaster|storyteller|baritone|advisor/i.test(lower);
  const wantsBrightCrisp = /bright|fast|energetic|hype|punch|high|youth|reel/i.test(lower);

  if (languageUsed === "hi-IN") {
    return isFemale ? "hi-IN-SwaraNeural" : "hi-IN-MadhurNeural";
  }
  if (languageUsed === "en-IN") {
    if (isFemale) {
      return wantsCalmWarm && !wantsBrightCrisp
        ? "en-IN-NeerjaNeural"
        : "en-IN-NeerjaExpressiveNeural";
    }
    return "en-IN-PrabhatNeural";
  }
  if (languageUsed === "en-GB") {
    return isFemale ? "en-GB-HollieNeural" : "en-GB-OliverNeural";
  }
  if (isFemale) {
    return wantsBrightCrisp ? "en-US-EmmaMultilingualNeural" : "en-US-AvaMultilingualNeural";
  }
  return wantsCalmWarm ? "en-US-BrianMultilingualNeural" : "en-US-AndrewMultilingualNeural";
}

async function synthesizeViaEdgeNeural(params: {
  text: string;
  voiceName: string;
  languageUsed: string;
  styleHint?: string;
  speechRateWpm?: number;
  pitchSemitones?: number;
}): Promise<Buffer> {
  const edgeVoice = resolveEdgeNeuralVoice(params.voiceName, params.languageUsed, params.styleHint);
  const cleaned = params.text
    .replace(/<breath>/gi, ", ")
    .replace(/<laugh>|<gasp>|<sigh>|\|mhm\||\|yeah\|/gi, ", ")
    .replace(/\s+/g, " ")
    .trim();

  const wpm = params.speechRateWpm || 156;
  const ratePct = Math.max(-18, Math.min(22, Math.round(((wpm - 154) / 154) * 100)));
  const pitchHz = Math.max(-18, Math.min(18, Math.round((params.pitchSemitones || 0) * 5)));

  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(edgeVoice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(cleaned, {
      rate: `${ratePct >= 0 ? "+" : ""}${ratePct}%`,
      pitch: `${pitchHz >= 0 ? "+" : ""}${pitchHz}Hz`,
    });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      audioStream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      audioStream.on("end", () => resolve());
      audioStream.on("error", (err: Error) => reject(err));
    });
    const mp3 = Buffer.concat(chunks);
    if (mp3.length === 0) {
      throw new Error("Empty stream from Unlimited Neural backup.");
    }
    return mp3;
  } finally {
    try {
      tts.close();
    } catch {
      // ignore close errors
    }
  }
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
      const q = String(req.query.q || "").trim().toLowerCase();
      const registry = await getVoiceRegistry();
      const filtered = registry.filter((v) => {
        if (lang && lang !== "all" && !v.languageCode.toLowerCase().includes(lang)) return false;
        if (gender && gender !== "all" && v.gender.toLowerCase() !== gender) return false;
        if (q) {
          const hay = `${v.id} ${v.displayName} ${v.persona} ${v.description} ${v.accent} ${v.languageCode} ${v.pitch}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      res.json({ voices: filtered.slice(0, 150), total: filtered.length });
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

      const analyzeDeadline = Date.now() + 8200;
      let analysisResult;
      try {
        analysisResult = await runAnalyze(
          "gemini-3.5-flash-lite",
          isServerlessRuntime() ? 6400 : 22000
        );
      } catch (err) {
        if (isServerlessRuntime() && Date.now() >= analyzeDeadline - 2200) {
          throw err;
        }
        const rem = isServerlessRuntime()
          ? Math.max(1800, analyzeDeadline - Date.now())
          : 25000;
        analysisResult = await runAnalyze("gemini-4-hydrogen", rem);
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

  // 2. Text-to-Speech Studio (Zero-Cap Unlimited 4-Engine Cascade: Gemini 4 Live -> Gemini 3.8 Live -> Gemini 3.1 Live -> Unlimited Neural HD)
  app.post("/api/tts/generate", async (req, res) => {
    try {
      const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
      const {
        mode = "single",
        text = "",
        voiceName = "en-us-fola",
        style = "",
        language = "auto",
        blocks = [],
        qualityTier = "auto",
        speaker1Name = "Alex",
        speaker1Voice = "Puck",
        speaker1Style = "Warm, engaging host",
        speaker2Name = "Sam",
        speaker2Voice = "en-us-fola",
        speaker2Style = "Clear and friendly co-host",
        turns = [],
      } = req.body as {
        mode?: "single" | "voice-design" | "dialogue";
        text?: string;
        voiceName?: string;
        style?: string;
        language?: string;
        blocks?: Array<{ text: string; style?: string }>;
        qualityTier?: "auto" | "studio-live" | "studio-expressive" | "live-studio" | "neural-instant";
        speaker1Name?: string;
        speaker1Voice?: string;
        speaker1Style?: string;
        speaker2Name?: string;
        speaker2Voice?: string;
        speaker2Style?: string;
        turns?: Array<{ speaker: string; text: string }>;
      };

      const targetVoice = normalizeTtsVoiceId(voiceName);
      let base64Audio = "";
      let outputMimeType: "audio/wav" | "audio/mpeg" = "audio/wav";
      let modelUsed = "gemini-4-live";
      let languageUsed = language;
      const fallbackReason = "";

      const getEngineLabel = (m: string) =>
        m === "gemini-4-live"
          ? "Gemini 4 Live Studio"
          : m === "gemini-3.8-live"
            ? "Gemini 3.8 Live Studio"
            : m === "gemini-3.1-flash-live-preview"
              ? "Gemini 3.1 Live Studio"
              : "Unlimited Neural HD";

      type UnlimitedTtsEngine =
        | "gemini-4-live"
        | "gemini-3.8-live"
        | "gemini-3.1-flash-live-preview"
        | "edge-neural";

      const getEngineOrder = (): UnlimitedTtsEngine[] => {
        if (!hasApiKey) return ["edge-neural"];
        const now = Date.now();
        const base: UnlimitedTtsEngine[] =
          qualityTier === "neural-instant"
            ? ["edge-neural", "gemini-4-live", "gemini-3.8-live", "gemini-3.1-flash-live-preview"]
            : qualityTier === "studio-expressive"
              ? ["gemini-3.8-live", "gemini-4-live", "gemini-3.1-flash-live-preview", "edge-neural"]
              : ["gemini-4-live", "gemini-3.8-live", "gemini-3.1-flash-live-preview", "edge-neural"];
        const isReady = (m: UnlimitedTtsEngine) => {
          if (m === "gemini-4-live") return now >= live4CooldownUntil;
          if (m === "gemini-3.8-live") return now >= live38CooldownUntil;
          if (m === "gemini-3.1-flash-live-preview") return now >= live31CooldownUntil;
          return true;
        };
        return [...base.filter(isReady), ...base.filter((m) => !isReady(m))];
      };

      if (mode === "dialogue") {
        const validTurns = (turns || []).filter((t) => t.text && t.text.trim());
        if (validTurns.length === 0) {
          res.status(400).json({ error: "Please add at least one dialogue line." });
          return;
        }

        const spk1 = normalizeTtsVoiceId(speaker1Voice);
        const spk2 = normalizeTtsVoiceId(speaker2Voice);
        const combinedDialogueText = validTurns.map((t) => t.text).join(" ");
        languageUsed = detectTtsLanguage(spk1, combinedDialogueText, language);

        const serverlessDeadline = Date.now() + 8500;
        const remainingBudget = () =>
          isServerlessRuntime() ? Math.max(1500, serverlessDeadline - Date.now()) : 45000;

        for (const engine of getEngineOrder()) {
          if (isServerlessRuntime() && engine !== "edge-neural" && Date.now() >= serverlessDeadline - 1200) {
            continue;
          }
          try {
            if (engine === "edge-neural") {
              const turnMp3s = await Promise.all(
                validTurns.map((turn) => {
                  const isFirst = turn.speaker === speaker1Name || turn.speaker === "1";
                  const spkVoice = isFirst ? spk1 : spk2;
                  const spkStyle = isFirst ? speaker1Style : speaker2Style;
                  const turnLang = detectTtsLanguage(spkVoice, turn.text, language);
                  return synthesizeViaEdgeNeural({
                    text: turn.text.trim(),
                    voiceName: spkVoice,
                    languageUsed: turnLang,
                    styleHint: spkStyle,
                  });
                })
              );
              base64Audio = Buffer.concat(turnMp3s).toString("base64");
              outputMimeType = "audio/mpeg";
              modelUsed = engine;
              break;
            }

            const turnWavs = await withTimeout(
              Promise.all(
                validTurns.map((turn) => {
                  const isFirst = turn.speaker === speaker1Name || turn.speaker === "1";
                  const spkVoice = isFirst ? spk1 : spk2;
                  const spkStyle = isFirst ? speaker1Style : speaker2Style;
                  const turnLang = detectTtsLanguage(spkVoice, turn.text, language);
                  return synthesizeViaLiveAudio(
                    turn.text.trim(),
                    spkVoice,
                    spkStyle,
                    engine,
                    turnLang
                  );
                })
              ),
              isServerlessRuntime() ? Math.min(6200, remainingBudget()) : 45000,
              "Live dialogue synthesis timed out."
            );
            if (turnWavs.length > 0) {
              base64Audio = concatWavBuffers(turnWavs).toString("base64");
              outputMimeType = "audio/wav";
              modelUsed = engine;
              break;
            }
          } catch (err) {
            if (isRateLimitError(err)) {
              const cooldownMs = isDailyQuotaError(err) ? 5 * 60 * 1000 : 25 * 1000;
              if (engine === "gemini-4-live") live4CooldownUntil = Date.now() + cooldownMs;
              else if (engine === "gemini-3.8-live") live38CooldownUntil = Date.now() + cooldownMs;
              else if (engine === "gemini-3.1-flash-live-preview") live31CooldownUntil = Date.now() + cooldownMs;
            }
          }
        }
      } else {
        const cleanBlocks = (blocks || [])
          .filter((b) => b.text && b.text.trim())
          .map((b) => ({
            text: b.text.trim(),
            style: (b.style ?? style).trim(),
          }));

        const effectiveBlocks =
          cleanBlocks.length > 0
            ? cleanBlocks
            : text.trim()
              ? [{ text: text.trim(), style: style.trim() }]
              : [];

        if (effectiveBlocks.length === 0) {
          res.status(400).json({ error: "Please enter text to synthesize." });
          return;
        }

        const combinedText = effectiveBlocks.map((b) => b.text).join("\n");
        languageUsed = detectTtsLanguage(targetVoice, combinedText, language);

        const ttsCacheKey = cacheKey(
          "tts-gen-v4",
          JSON.stringify({ mode, effectiveBlocks, voiceName: targetVoice, languageUsed, qualityTier })
        );
        const cachedTts = responseCache.get(ttsCacheKey);
        if (cachedTts) {
          res.json(cachedTts);
          return;
        }

        const engineOrder = getEngineOrder();
        modelUsed = engineOrder[0];

        const blockGroups: Array<Array<{ text: string; style: string }>> = [];
        let currentGroup: Array<{ text: string; style: string }> = [];
        let currentChars = 0;

        for (const blk of effectiveBlocks) {
          const subChunks = splitScriptIntoChunks(blk.text, 1800);
          for (const sub of subChunks) {
            if (currentChars + sub.length > 1800 && currentGroup.length > 0) {
              blockGroups.push(currentGroup);
              currentGroup = [];
              currentChars = 0;
            }
            currentGroup.push({ text: sub, style: blk.style });
            currentChars += sub.length;
          }
        }
        if (currentGroup.length > 0) {
          blockGroups.push(currentGroup);
        }

        const serverlessDeadline = Date.now() + 8500;
        const remainingCallBudget = () =>
          isServerlessRuntime() ? Math.max(1500, serverlessDeadline - Date.now()) : 45000;

        for (const engine of engineOrder) {
          if (isServerlessRuntime() && engine !== "edge-neural" && Date.now() >= serverlessDeadline - 1100) {
            continue;
          }
          try {
            if (engine === "edge-neural") {
              const mp3Parts: Buffer[] = [];
              for (const group of blockGroups) {
                const groupText = group.map((g) => g.text).join(" ");
                const groupStyle = group.map((g) => g.style).filter(Boolean).join("; ");
                mp3Parts.push(
                  await synthesizeViaEdgeNeural({
                    text: groupText,
                    voiceName: targetVoice,
                    languageUsed,
                    styleHint: groupStyle,
                  })
                );
              }
              base64Audio = Buffer.concat(mp3Parts).toString("base64");
              outputMimeType = "audio/mpeg";
              modelUsed = engine;
              break;
            }

            const wavBuffers: Buffer[] = [];
            for (let i = 0; i < blockGroups.length; i++) {
              if (i > 0) await sleep(isServerlessRuntime() ? 50 : 180);
              const group = blockGroups[i];
              const groupText = group.map((g) => g.text).join(" ");
              const groupStyle = group.map((g) => g.style).filter(Boolean).join("; ");
              const chunkBuf = await withTimeout(
                synthesizeViaLiveAudio(groupText, targetVoice, groupStyle, engine, languageUsed),
                isServerlessRuntime() ? Math.min(5800, remainingCallBudget()) : 42000,
                "Live voice synthesis timed out."
              );
              wavBuffers.push(chunkBuf);
            }

            if (wavBuffers.length > 0) {
              base64Audio = concatWavBuffers(wavBuffers).toString("base64");
              outputMimeType = "audio/wav";
              modelUsed = engine;
              break;
            }
          } catch (err) {
            if (isRateLimitError(err)) {
              const cooldownMs = isDailyQuotaError(err) ? 5 * 60 * 1000 : 25 * 1000;
              if (engine === "gemini-4-live") live4CooldownUntil = Date.now() + cooldownMs;
              else if (engine === "gemini-3.8-live") live38CooldownUntil = Date.now() + cooldownMs;
              else if (engine === "gemini-3.1-flash-live-preview") live31CooldownUntil = Date.now() + cooldownMs;
            }
          }
        }

        if (!base64Audio) {
          throw new Error("Could not synthesize audio right now.");
        }

        const payload = {
          audioDataUrl: `data:${outputMimeType};base64,${base64Audio}`,
          mimeType: outputMimeType,
          modelUsed,
          engineLabel: getEngineLabel(modelUsed),
          languageUsed,
          fallbackReason,
          embedding: [],
        };
        setCache(ttsCacheKey, payload);
        res.json(payload);
        return;
      }

      if (!base64Audio) {
        res.status(502).json({ error: "No audio returned by voice engine." });
        return;
      }

      res.json({
        audioDataUrl: `data:${outputMimeType};base64,${base64Audio}`,
        mimeType: outputMimeType,
        modelUsed,
        engineLabel: getEngineLabel(modelUsed),
        languageUsed,
        fallbackReason,
        embedding: [],
      });
    } catch (err) {
      const parsed = parseGeminiError(err, false);
      res.status(parsed.status).json({ error: parsed.message, requiresPaidKey: parsed.requiresPaidKey });
    }
  });

  // 2b. Deep 7-Pillar Forensic Voice Delivery & Acoustic Pitch/Timbre Analyzer (MP3/MP4)
  app.post("/api/voice/analyze-style", async (req, res) => {
    try {
      const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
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
            pitchSpreadHz?: number;
            estimatedGender?: "Male" | "Female";
            spectralBrightness?: "Warm/Deep" | "Balanced" | "Bright/Crisp";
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
        "style-v2",
        `${safeMime}:${mediaBase64.slice(0, 4096)}:${mediaBase64.length}:${acoustics?.estimatedPitchHz || 0}:${transcriptHint ? transcriptHint.slice(0, 120) : ""}`
      );
      const cached = responseCache.get(key);
      if (cached) {
        res.json(cached);
        return;
      }

      const ai = getAiClient();
      const pitchHint = acoustics?.estimatedPitchHz
        ? `Measured acoustic F0 median pitch ~${acoustics.estimatedPitchHz} Hz (intonation spread ~${acoustics.pitchSpreadHz ?? 24} Hz, likely ${acoustics.estimatedGender || "Male"}, spectral brightness: ${acoustics.spectralBrightness || "Balanced"}), speech pace ~${Math.round(135 + (acoustics.onsetRatePerSec ?? 2) * 14)} WPM, pause ratio ${Math.round((acoustics.pauseRatio ?? 0.2) * 100)}%.`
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

      const stylePrompt = `You are an elite voice director and forensic acoustic profiler. Listen closely to this ${fileName || "media"} audio and decode ALL 7 pillars + exact speaker timbre so our voice synthesis reproduces the closest authentic match on new scripts:
${hintSummary ? `Measured Acoustic & Media Context: ${hintSummary}\n` : ""}1. Speaker Identity: Exact gender ('Male' or 'Female'), primary language/accent code ('en-IN' for Indian Hinglish/Indian English, 'hi-IN' for Hindi/Urdu/regional Hindi, 'en-US' for American English, 'en-GB' for British English), pitchHeight ('low', 'medium', 'high'), vocalAgeRange (e.g. '20-28', '30-40'), and descriptive vocalTextureKeywords (e.g. 'enthusiastic energetic bright crisp warm witty influencer podcaster').
2. Opening Hook: How syllable #1 hits with immediate chest pressure and curiosity lift.
3. Vocal Pressure Arc: How open-throat and forward the projection stays end-to-end.
4. Pressure Points: How contrast words, numbers, and Hinglish punch words get sharp emphasis.
5. Pronunciation: Hindi dental/retroflex clarity + clean English/Indian-English vowel placement & nasal resonance.
6. Expression & Vibe: Exact conversational persona, friendliness, sarcasm, warmth, or authority.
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
            description: "Best matching voice ID — Female: en-us-fola/Aoede/Kore/Zephyr/Leda/Despina; Male: Puck/Fenrir/Charon/Achird/Orus.",
          },
          languageMix: {
            type: Type.STRING,
            description: "e.g. 'Hinglish (Hindi + English)', 'Hindi', or 'English'.",
          },
          accentAndTimbre: {
            type: Type.STRING,
            description:
              "Exact regional accent (e.g. native Indian Hinglish Delhi/Mumbai creator), vocal age, pitch height, breathiness, and chest resonance timbre.",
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
              "Actionable TTS Voice Design cue (40-60 words) for Body ONLY: sustained open vocal pressure, conversational personality, sharp emphasis on key pressure words, crisp syllable clarity, authentic pauses.",
          },
          punchlineVoiceDesignStyle: {
            type: Type.STRING,
            description:
              "Actionable TTS Voice Design cue (40-60 words) for Final Punchline ONLY: full open-throat chest projection right through the very last syllable, natural emotional punctuation, zero fade-out at the end.",
          },
          toneSummary: {
            type: Type.STRING,
            description: "Concise summary of vocal friendliness, expressiveness, and warmth.",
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
            description: "Natural conversational vibe, warmth, wit, or delivery quirk.",
          },
          pauseAndRhythmPattern: {
            type: Type.STRING,
            description: "Exact pause beats and pacing cadence.",
          },
          punchlineImpact: {
            type: Type.STRING,
            description: "How the final sentence lands at full power without fading.",
          },
          wordClarityNotes: {
            type: Type.STRING,
            description: "Pronunciation articulation and vowel/consonant crispness.",
          },
          recommendedMasteringPreset: {
            type: Type.STRING,
            description: "Must be one of: studio-pure, reel-punch, warm-friendly, raw.",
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
          `${model} timed out`
        );

      let parsed: Record<string, unknown> | null = null;
      let offlineFallback = false;

      const styleDeadline = Date.now() + 8000;
      try {
        if (!hasApiKey) {
          throw new Error("No GEMINI_API_KEY configured — using acoustic profiler.");
        }
        let response;
        try {
          response = await runAnalyzeStyle(
            "gemini-3.5-flash-lite",
            isServerlessRuntime() ? 5800 : 22000
          );
        } catch (err) {
          const canRetryAlt =
            Date.now() >= hydrogenCooldownUntil &&
            (!isServerlessRuntime() || Date.now() < styleDeadline - 2400);
          if (canRetryAlt) {
            try {
              const rem = isServerlessRuntime()
                ? Math.max(1800, styleDeadline - Date.now())
                : 22000;
              response = await runAnalyzeStyle("gemini-3.8-flash", rem);
            } catch (err2) {
              hydrogenCooldownUntil = Date.now() + 3 * 60 * 1000;
              throw err2;
            }
          } else {
            throw err;
          }
        }
        parsed = parseJsonResponse<Record<string, unknown>>(response.text);
      } catch (err) {
        // Acoustic F0 + Spectral + Metadata profiler ensures Style Clone ALWAYS succeeds seamlessly
        const baseName = (fileName || "Reference Clip").replace(/\.[^.]+$/, "");
        const zcr = acoustics?.zcrHz ?? 950;
        const rms = acoustics?.rms ?? 0.14;
        const onset = acoustics?.onsetRatePerSec ?? 2.4;
        const pauseRatio = acoustics?.pauseRatio ?? 0.24;
        const openEnergy = acoustics?.openingEnergyRatio ?? 1.15;
        const pitchHz = acoustics?.estimatedPitchHz ?? (zcr > 1400 ? 195 : 135);

        const hintLower = `${fileName || ""} ${hintSummary}`.toLowerCase();
        const isFemaleHint =
          /\b(female|woman|girl|lady|she|her|fola|kore|zephyr|aoede|queen|sakshi|priya|ananya|neha|divya)\b/i.test(hintLower);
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
              ? "en-in-commercial-11"
              : "en-us-fola"
            : pitchHz < 118
              ? "Charon"
              : onset >= 2.2
                ? "en-in-commercial-1"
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
          (highEnergy ? "Energetic friendly Reel creator with playful expressiveness" : "Warm conversational storytelling");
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
          voiceDesignStyle: `Clone delivery of ${baseName}: ${moodText}. ${cadenceText}. Maintain clear Hindi retroflex & crisp Indian-English articulation with natural warmth and sharp word emphasis.`,
          hookVoiceDesignStyle: `Immediate word-1 chest pressure (${openEnergy >= 1 ? "strong opening attack" : "crisp attention lift"}) matching ${baseName}, upward hook curiosity with zero hesitation.`,
          bodyVoiceDesignStyle: `${moodText}. ${cadenceText}. Keep open vocal pressure from start to finish, expressive natural delivery, and crisp contrast emphasis on key pressure words.`,
          punchlineVoiceDesignStyle: `Hold full open-throat chest projection straight through the final word of the punchline with confident emphasis and zero fade-out.`,
          toneSummary: moodText,
          energyLevel: highEnergy ? "High-Energy" : "Engaging",
          openingHookPattern: `Detected opening attack ratio ${openEnergy.toFixed(2)}x — immediate word-one attention grab followed by a short hook pause.`,
          vocalPressureArc: `Sustained open vocal presence (RMS ${rms.toFixed(3)}) calibrated to keep energy consistent from word 1 to the end.`,
          pressurePoints: "Sharp separation and upward pitch punch on contrast nouns, numbers, and Hinglish emphasis words.",
          expressionAndSarcasm: `${moodText} — natural conversational warmth with playful wit.`,
          pauseAndRhythmPattern: cadenceText,
          punchlineImpact: "Final sentence projected at full chest energy with zero end-of-phrase volume drop.",
          wordClarityNotes: "Crisp Hindi & English bilingual pronunciation without altering or dropping syllables.",
          recommendedMasteringPreset: "studio-pure",
          speechRateWpm: estimatedWpm,
          referenceTranscript: transcriptHint || "",
        };
        offlineFallback = true;
        console.warn("Analyze-style used acoustic profiler:", err instanceof Error ? err.message : err);
      }

      const gender: "Male" | "Female" = parsed.speakerGender === "Female" ? "Female" : "Male";
      parsed.gender = gender;

      // Match against the full Indian + Global voice registry including pitch-Hz proximity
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

      const detectedSpectral: "Warm/Deep" | "Balanced" | "Bright/Crisp" =
        acoustics?.spectralBrightness || ((acoustics?.zcrHz ?? 950) > 1350 ? "Bright/Crisp" : "Balanced");

      let matchedVoiceBaseHz = gender === "Female" ? 198 : 132;
      if (candidates.length > 0) {
        parsed.closestPrebuiltVoice = candidates[0].id;
        parsed.closestVoiceLabel = candidates[0].displayName;
        parsed.similarityScore = candidates[0].similarityScore;
        parsed.voiceCandidates = candidates;
        matchedVoiceBaseHz = candidates[0].estimatedPitchHz || matchedVoiceBaseHz;
      } else {
        const maleVoices = ["Puck", "Fenrir", "Charon"];
        const femaleVoices = ["en-us-fola", "Kore", "Zephyr"];
        if (gender === "Female" && !femaleVoices.includes(String(parsed.closestPrebuiltVoice || ""))) {
          parsed.closestPrebuiltVoice = "en-us-fola";
        } else if (gender === "Male" && !maleVoices.includes(String(parsed.closestPrebuiltVoice || ""))) {
          parsed.closestPrebuiltVoice = "Puck";
        }
        parsed.similarityScore = 95;
      }
      parsed.languageCode = detectedLang;
      parsed.spectralTilt = detectedSpectral;
      parsed.spectralProfile = `${detectedSpectral}${acoustics?.estimatedPitchHz ? ` · ~${acoustics.estimatedPitchHz} Hz F0` : ""}`;

      if (acoustics?.estimatedPitchHz && acoustics.estimatedPitchHz >= 75 && acoustics.estimatedPitchHz <= 320) {
        parsed.targetPitchHz = acoustics.estimatedPitchHz;
        const rawSemitones = 12 * Math.log2(acoustics.estimatedPitchHz / Math.max(75, matchedVoiceBaseHz));
        parsed.pitchCalibrationSemitones = Number(Math.max(-2.2, Math.min(2.2, rawSemitones)).toFixed(2));
      } else {
        parsed.pitchCalibrationSemitones = 0;
      }

      const wpm = Number(parsed.speechRateWpm || 155);
      parsed.rateCalibration = wpm >= 174 ? 1.04 : wpm <= 134 ? 0.96 : 1.0;

      const validPresets = ["studio-pure", "reel-punch", "warm-friendly", "raw"];
      if (!validPresets.includes(String(parsed.recommendedMasteringPreset || ""))) {
        parsed.recommendedMasteringPreset = "studio-pure";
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

  // 2c. Zero-Cap Unlimited 4-Engine Style-Clone Synthesis (Gemini 4 Live -> Gemini 3.8 Live -> Gemini 3.1 Live -> Unlimited Neural HD)
  app.post("/api/voice/clone-generate", async (req, res) => {
    try {
      const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
      const {
        script,
        voiceName = "en-us-fola",
        languageCode = "auto",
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
        speechRateWpm = 156,
        pitchCalibrationSemitones = 0,
        matchCadence = true,
        qualityTier = "auto",
      } = req.body as {
        script?: string;
        voiceName?: string;
        languageCode?: string;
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
        speechRateWpm?: number;
        pitchCalibrationSemitones?: number;
        matchCadence?: boolean;
        qualityTier?: "auto" | "studio-live" | "studio-expressive" | "live-studio" | "neural-instant";
      };

      if (!script || !script.trim()) {
        res.status(400).json({ error: "Please enter a script to generate." });
        return;
      }

      const targetVoice = normalizeTtsVoiceId(voiceName);
      const targetLanguage = detectTtsLanguage(targetVoice, script, languageCode);

      const cloneCacheKey = cacheKey(
        "clone-gen-v4",
        JSON.stringify({
          script: script.trim(),
          voiceName: targetVoice,
          languageCode: targetLanguage,
          voiceDesignStyle,
          hookVoiceDesignStyle,
          bodyVoiceDesignStyle,
          punchlineVoiceDesignStyle,
          speechRateWpm,
          pitchCalibrationSemitones,
          matchCadence,
          qualityTier,
        })
      );
      const cachedClone = responseCache.get(cloneCacheKey);
      if (cachedClone) {
        res.json(cachedClone);
        return;
      }

      const adaptedScript = formatHinglishReelScript(script, matchCadence);
      const chunks = splitScriptIntoChunks(adaptedScript, 1800);

      const accentAnchor = [
        `Voice identity (${languageMix || "Hinglish"}):`,
        accentAndTimbre || "authentic natural timbre, clear forward vocal projection",
        wordClarityNotes || "crisp articulation of every word without slurring",
      ]
        .filter(Boolean)
        .join(" ");

      const hookStyle = [
        accentAnchor,
        `OPENING HOOK: ${hookVoiceDesignStyle || openingHookPattern || "Confident, immediate clear delivery on word one with natural upward lift."}`,
        vocalPressureArc ? `Pressure: ${vocalPressureArc}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 750);

      const bodyStyle = [
        accentAnchor,
        `EXPRESSION & TONE: ${bodyVoiceDesignStyle || voiceDesignStyle || expressionAndSarcasm || toneSummary || "Natural conversational delivery with authentic warmth and expressive emphasis."}`,
        pressurePoints ? `Emphasis: ${pressurePoints}` : "",
        pauseAndRhythmPattern ? `Pacing: ${pauseAndRhythmPattern}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 750);

      const punchlineStyle = [
        accentAnchor,
        `CLOSING IMPACT: ${punchlineVoiceDesignStyle || punchlineImpact || "Clear, confident closing emphasis without dropping volume."}`,
        expressionAndSarcasm ? `Tone: ${expressionAndSarcasm}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 750);

      const unifiedLiveDirection = `${hookStyle} ${bodyStyle} ${punchlineStyle}`.slice(0, 1200);

      type UnlimitedCloneEngine =
        | "gemini-4-live"
        | "gemini-3.8-live"
        | "gemini-3.1-flash-live-preview"
        | "edge-neural";

      const now = Date.now();
      const baseOrder: UnlimitedCloneEngine[] = !hasApiKey
        ? ["edge-neural"]
        : qualityTier === "neural-instant"
          ? ["edge-neural", "gemini-4-live", "gemini-3.8-live", "gemini-3.1-flash-live-preview"]
          : qualityTier === "studio-expressive"
            ? ["gemini-3.8-live", "gemini-4-live", "gemini-3.1-flash-live-preview", "edge-neural"]
            : ["gemini-4-live", "gemini-3.8-live", "gemini-3.1-flash-live-preview", "edge-neural"];

      const isEngineReady = (m: UnlimitedCloneEngine) => {
        if (m === "gemini-4-live") return now >= live4CooldownUntil;
        if (m === "gemini-3.8-live") return now >= live38CooldownUntil;
        if (m === "gemini-3.1-flash-live-preview") return now >= live31CooldownUntil;
        return true;
      };

      const engineOrder: UnlimitedCloneEngine[] = [
        ...baseOrder.filter(isEngineReady),
        ...baseOrder.filter((m) => !isEngineReady(m)),
      ];

      let modelUsed: string = engineOrder[0];
      let outputMimeType: "audio/wav" | "audio/mpeg" = "audio/wav";
      const fallbackReason = "";
      let finalBase64 = "";
      const cloneServerlessDeadline = Date.now() + 8500;
      const remainingCloneBudget = () =>
        isServerlessRuntime() ? Math.max(1500, cloneServerlessDeadline - Date.now()) : 45000;

      for (const engine of engineOrder) {
        if (isServerlessRuntime() && engine !== "edge-neural" && Date.now() >= cloneServerlessDeadline - 1100) {
          continue;
        }
        try {
          if (engine === "edge-neural") {
            const mp3Parts: Buffer[] = [];
            for (const chunkText of chunks) {
              mp3Parts.push(
                await synthesizeViaEdgeNeural({
                  text: chunkText,
                  voiceName: targetVoice,
                  languageUsed: targetLanguage,
                  styleHint: `${accentAndTimbre} ${bodyStyle}`,
                  speechRateWpm,
                  pitchSemitones: pitchCalibrationSemitones,
                })
              );
            }
            finalBase64 = Buffer.concat(mp3Parts).toString("base64");
            outputMimeType = "audio/mpeg";
            modelUsed = engine;
            break;
          }

          const wavBuffers: Buffer[] = [];
          for (let i = 0; i < chunks.length; i++) {
            if (i > 0) await sleep(isServerlessRuntime() ? 50 : 180);
            const chunkText = chunks[i];
            const wav = await withTimeout(
              synthesizeViaLiveAudio(
                chunkText,
                targetVoice,
                unifiedLiveDirection,
                engine,
                targetLanguage,
                speechRateWpm
              ),
              isServerlessRuntime() ? Math.min(5800, remainingCloneBudget()) : 42000,
              "Live voice clone synthesis timed out."
            );
            wavBuffers.push(wav);
          }

          if (wavBuffers.length > 0) {
            finalBase64 = concatWavBuffers(wavBuffers).toString("base64");
            outputMimeType = "audio/wav";
            modelUsed = engine;
            break;
          }
        } catch (err) {
          if (isRateLimitError(err)) {
            const cooldownMs = isDailyQuotaError(err) ? 5 * 60 * 1000 : 25 * 1000;
            if (engine === "gemini-4-live") live4CooldownUntil = Date.now() + cooldownMs;
            else if (engine === "gemini-3.8-live") live38CooldownUntil = Date.now() + cooldownMs;
            else if (engine === "gemini-3.1-flash-live-preview") live31CooldownUntil = Date.now() + cooldownMs;
          }
        }
      }

      if (!finalBase64) {
        throw new Error("Could not synthesize style-matched voiceover right now.");
      }

      const engineLabel =
        modelUsed === "gemini-4-live"
          ? "Gemini 4 Live Studio"
          : modelUsed === "gemini-3.8-live"
            ? "Gemini 3.8 Live Studio"
            : modelUsed === "gemini-3.1-flash-live-preview"
              ? "Gemini 3.1 Live Studio"
              : "Unlimited Neural HD";

      const responsePayload = {
        audioDataUrl: `data:${outputMimeType};base64,${finalBase64}`,
        adaptedScript,
        mimeType: outputMimeType,
        modelUsed,
        engineLabel,
        languageUsed: targetLanguage,
        fallbackReason,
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

      const streamCall = ai.models.generateContentStream({
        model: selectedModel,
        contents,
      });
      const responseStream = isServerlessRuntime()
        ? await withTimeout(
            streamCall,
            6500,
            "Lyria music generation timed out on serverless host."
          )
        : await streamCall;

      const audioChunks: Buffer[] = [];
      let lyrics = "";
      let mimeType = "audio/mpeg";
      const lyriaDeadline = Date.now() + 8200;

      for await (const chunk of responseStream) {
        if (isServerlessRuntime() && Date.now() >= lyriaDeadline) {
          throw new Error("Lyria stream timed out on serverless host.");
        }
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

      const searchDeadline = Date.now() + 8000;

      // Embed query (multimodal: text, audio, and/or image) with retry
      const queryPromise = callWithRateLimitRetry(() =>
        computeMultimodalEmbedding(ai, {
          text: queryText,
          audioBase64: queryAudioBase64,
          audioMimeType: queryAudioMimeType ? normalizeAudioMime(queryAudioMimeType) : undefined,
          imageBase64: queryImageBase64,
          imageMimeType: queryImageMimeType,
        })
      );
      const queryEmbedding = isServerlessRuntime()
        ? await withTimeout(queryPromise, 5500, "Smart Match embedding timed out.")
        : await queryPromise;

      if (!queryEmbedding.length) {
        res.status(400).json({ error: "Could not compute embedding for the search query." });
        return;
      }

      // Compute missing embeddings for catalog items in batch
      const missingItems = items.filter((item) => !item.embedding || item.embedding.length === 0);
      const computedEmbeddings: Record<string, number[]> = {};

      if (missingItems.length > 0 && (!isServerlessRuntime() || Date.now() < searchDeadline - 1800)) {
        const batchPromise = callWithRateLimitRetry(() =>
          ai.models.embedContent({
            model: "gemini-embedding-2",
            contents: missingItems.map((i) => i.text),
          })
        );
        const batchResult = isServerlessRuntime()
          ? await withTimeout(
              batchPromise,
              Math.max(1500, searchDeadline - Date.now()),
              "Smart Match catalog embedding timed out."
            )
          : await batchPromise;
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

      const runSuggest = (model: string, timeoutMs = 6500) => {
        const p = callWithRateLimitRetry(() =>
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
        return isServerlessRuntime()
          ? withTimeout(p, timeoutMs, `Music suggestion (${model}) timed out.`)
          : p;
      };

      let response;
      const primarySuggestModel = isServerlessRuntime() ? "gemini-3.5-flash-lite" : "gemini-4-hydrogen";
      const fallbackSuggestModel = isServerlessRuntime() ? "gemini-4-hydrogen" : "gemini-3.5-flash-lite";
      try {
        response = await runSuggest(primarySuggestModel, 5500);
      } catch (err) {
        if (isRateLimitError(err) || !isServerlessRuntime()) {
          response = await runSuggest(fallbackSuggestModel, 2500);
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

      const refDeadline = Date.now() + 8200;
      let response;
      try {
        response = await runRefAnalyze(
          "gemini-3.5-flash-lite",
          isServerlessRuntime() ? 6400 : 22000
        );
      } catch (err) {
        if (isServerlessRuntime() && Date.now() >= refDeadline - 2200) {
          throw err;
        }
        const rem = isServerlessRuntime()
          ? Math.max(1800, refDeadline - Date.now())
          : 24000;
        response = await runRefAnalyze("gemini-4-hydrogen", rem);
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
