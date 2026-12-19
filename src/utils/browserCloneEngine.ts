import * as ort from "onnxruntime-web";
import {
  AutoFeatureExtractor,
  PreTrainedTokenizer,
  WeSpeakerResNetModel,
  cos_sim,
  env as hfEnv,
  pipeline,
} from "@huggingface/transformers";
import {
  BROWSER_CLONE_MODELS,
  type BrowserCloneModelId,
  fetchCachedModelBytes,
} from "./browserCloneModels";

export interface BrowserProgressEvent {
  phase:
    | "downloading"
    | "initializing"
    | "encoding-reference"
    | "synthesizing"
    | "decoding-audio"
    | "verifying"
    | "complete";
  modelId: string;
  fileName?: string;
  loadedBytes?: number;
  totalBytes?: number;
  percent: number;
  detail: string;
}

export type BrowserProgressCallback = (event: BrowserProgressEvent) => void;

export interface BrowserSynthesisParams {
  modelId: BrowserCloneModelId;
  text: string;
  language: "hi" | "en" | "hinglish" | "auto";
  referenceWavBytes: Uint8Array;
  exaggeration?: number;
  temperature?: number;
  repetitionPenalty?: number;
  lsdSteps?: number;
  preferWebGpu?: boolean;
  ortWasmBaseUrl?: string;
  onProgress?: BrowserProgressCallback;
  signal?: AbortSignal;
}

export interface BrowserSynthesisResult {
  wavBytes: Uint8Array;
  pcmFloat32: Float32Array;
  sampleRate: 24000;
  durationSec: number;
  elapsedMs: number;
  executionProvider: "webgpu" | "wasm";
  modelId: BrowserCloneModelId;
  modelLabel: string;
  languageUsed: string;
  warnings: string[];
  unkTokenCount?: number;
}

export interface SpeakerVerificationResult {
  rawCosine: number;
  similarityPct: number;
  modelId: string;
  bandLabel: "Strong Match" | "Borderline / Same-Speaker Variance" | "Low Match / Distinct Speaker";
  sameSpeakerTypicalRange: string;
  differentSpeakerTypicalRange: string;
  honestCalibrationNote: string;
}

export interface LocalTranscriptionResult {
  text: string;
  languageUsed: string;
  modelId: string;
  elapsedMs: number;
}

let ortConfiguredKey = "";

export function configureOrtEnv(ortWasmBaseUrl?: string): void {
  const target = ortWasmBaseUrl || "";
  if (ortConfiguredKey === target && ortConfiguredKey !== "__unset__") {
    return;
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  if (target) {
    ort.env.wasm.wasmPaths = target.endsWith("/") ? target : `${target}/`;
  }
  // Configure Transformers.js safely for Netlify / GitHub Pages
  if (typeof caches !== "undefined") {
    hfEnv.useBrowserCache = true;
  }
  hfEnv.allowLocalModels = false;
  hfEnv.allowRemoteModels = true;
  if (ort.env.wasm.wasmPaths && hfEnv.backends?.onnx?.wasm) {
    hfEnv.backends.onnx.wasm.numThreads = 1;
    hfEnv.backends.onnx.wasm.proxy = false;
  }
  ortConfiguredKey = target || "__configured__";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Generation cancelled by user.", "AbortError");
  }
}

export function hashBytesFast(bytes: Uint8Array): string {
  // Full-buffer 64-bit dual-lane FNV-1a + DJB2 hash so equal-length clips never collide
  let h1 = 2166136261 >>> 0;
  let h2 = 5381 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = ((Math.imul(h2, 33) ^ b) + (i & 255)) >>> 0;
  }
  return `${bytes.length}-${h1.toString(16)}-${h2.toString(16)}`;
}

export function decodeWavBytesToMonoFloat32(wavBytes: Uint8Array): {
  samples: Float32Array;
  sampleRate: number;
} {
  if (wavBytes.byteLength < 44) {
    throw new Error("Reference WAV buffer is too small.");
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const riff =
    String.fromCharCode(wavBytes[0], wavBytes[1], wavBytes[2], wavBytes[3]);
  if (riff !== "RIFF") {
    throw new Error("Reference audio buffer must be PCM WAV.");
  }

  let offset = 12;
  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= wavBytes.byteLength) {
    const id = String.fromCharCode(
      wavBytes[offset],
      wavBytes[offset + 1],
      wavBytes[offset + 2],
      wavBytes[offset + 3]
    );
    const chunkSize = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      audioFormat = view.getUint16(offset + 8, true);
      numChannels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      bitsPerSample = view.getUint16(offset + 22, true);
    } else if (id === "data") {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, wavBytes.byteLength - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataSize <= 0) {
    throw new Error("Reference WAV contains no PCM audio frames.");
  }

  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const totalFrames = Math.floor(dataSize / (bytesPerSample * numChannels));
  const mono = new Float32Array(totalFrames);

  for (let i = 0; i < totalFrames; i++) {
    let sum = 0;
    for (let c = 0; c < numChannels; c++) {
      const pos = dataOffset + (i * numChannels + c) * bytesPerSample;
      let sample = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sample = view.getFloat32(pos, true);
      } else if (bitsPerSample === 16) {
        sample = view.getInt16(pos, true) / 32768;
      } else if (bitsPerSample === 32) {
        sample = view.getInt32(pos, true) / 2147483648;
      } else if (bitsPerSample === 8) {
        sample = (wavBytes[pos] - 128) / 128;
      }
      sum += sample;
    }
    mono[i] = sum / numChannels;
  }

  return { samples: mono, sampleRate };
}

export function resampleLinearPcm(
  samples: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (fromRate === toRate || samples.length === 0) {
    return samples;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(samples.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    out[i] = samples[idx0] * (1 - frac) + samples[idx1] * frac;
  }
  return out;
}

function tryDisposeTensor(t: unknown): void {
  try {
    if (t && typeof (t as { dispose?: () => void }).dispose === "function") {
      (t as { dispose: () => void }).dispose();
    }
  } catch {
    // ignore ORT double-dispose edge cases
  }
}

export function applyEdgeTaper(
  samples: Float32Array,
  sampleRate: number,
  fadeMs = 12
): Float32Array {
  const fadeSamples = Math.min(Math.floor(samples.length / 4), Math.floor((sampleRate * fadeMs) / 1000));
  if (fadeSamples <= 1) return samples;
  const out = new Float32Array(samples);
  for (let i = 0; i < fadeSamples; i++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
    out[i] *= gain;
    out[out.length - 1 - i] *= gain;
  }
  return out;
}

export function concatFloat32WithCrossfade(
  segments: Float32Array[],
  sampleRate: number,
  pauseSec = 0.14,
  fadeMs = 14
): Float32Array {
  const nonEmpty = segments.filter((s) => s.length > 0);
  if (nonEmpty.length === 0) return new Float32Array(0);
  if (nonEmpty.length === 1) return applyEdgeTaper(nonEmpty[0], sampleRate, fadeMs);

  const pauseSamples = Math.max(0, Math.floor(sampleRate * pauseSec));
  const tapered = nonEmpty.map((s) => applyEdgeTaper(s, sampleRate, fadeMs));
  const totalLen =
    tapered.reduce((acc, s) => acc + s.length, 0) + pauseSamples * (tapered.length - 1);
  const out = new Float32Array(totalLen);
  let cursor = 0;
  for (let i = 0; i < tapered.length; i++) {
    out.set(tapered[i], cursor);
    cursor += tapered[i].length;
    if (i < tapered.length - 1) {
      cursor += pauseSamples;
    }
  }
  return out;
}

function scoreWindowCleanliness(
  samples: Float32Array,
  start: number,
  len: number,
  sampleRate: number
): number {
  const end = Math.min(samples.length, start + len);
  const actualLen = Math.max(1, end - start);
  const frameLen = Math.max(64, Math.floor(sampleRate * 0.03));
  const frameRms: number[] = [];
  let sumSq = 0;
  let clipped = 0;
  let zeroCrossings = 0;
  let prev = samples[start] || 0;

  for (let i = start; i < end; i++) {
    const s = samples[i];
    sumSq += s * s;
    if (Math.abs(s) >= 0.985) clipped++;
    if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) zeroCrossings++;
    prev = s;
  }

  for (let pos = start; pos < end; pos += frameLen) {
    const fEnd = Math.min(end, pos + frameLen);
    let fSq = 0;
    for (let i = pos; i < fEnd; i++) fSq += samples[i] * samples[i];
    frameRms.push(Math.sqrt(fSq / Math.max(1, fEnd - pos)));
  }

  const rms = Math.sqrt(sumSq / actualLen);
  if (rms < 0.008) return -1;

  const sorted = [...frameRms].sort((a, b) => a - b);
  const noiseFloor = Math.max(1e-4, sorted[Math.floor(sorted.length * 0.15)] || 1e-4);
  const activeCount = frameRms.filter((r) => r >= Math.max(0.015, noiseFloor * 2.4)).length;
  const speechDuty = activeCount / Math.max(1, frameRms.length);
  const snrEstimate = Math.min(40, 20 * Math.log10(rms / noiseFloor));

  const zcrHz = zeroCrossings / (2 * (actualLen / sampleRate));
  const hissPenalty = zcrHz > 3400 ? (zcrHz - 3400) / 1000 : 0;
  const clipPenalty = (clipped / actualLen) * 60;
  const silencePenalty = speechDuty < 0.35 ? (0.35 - speechDuty) * 20 : 0;

  return snrEstimate * 0.7 + speechDuty * 12 + Math.min(6, rms * 25) - clipPenalty - hissPenalty - silencePenalty;
}

export function selectActiveSpeechWindow(
  samples: Float32Array,
  sampleRate: number,
  maxSeconds = 12
): Float32Array {
  const maxSamples = Math.floor(sampleRate * maxSeconds);
  if (samples.length <= maxSamples || maxSamples <= 0) {
    return samples;
  }
  const step = Math.max(1, Math.floor(sampleRate * 0.5));
  let bestStart = 0;
  let bestScore = -Infinity;
  for (let start = 0; start + maxSamples <= samples.length; start += step) {
    const score = scoreWindowCleanliness(samples, start, maxSamples, sampleRate);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  return samples.slice(bestStart, bestStart + maxSamples);
}

export function selectCleanSpeechSegments(
  samples: Float32Array,
  sampleRate: number,
  maxSeconds = 12
): Float32Array {
  const maxSamples = Math.floor(sampleRate * maxSeconds);
  if (samples.length <= maxSamples || maxSamples <= 0) {
    return samples;
  }
  const bestContinuous = selectActiveSpeechWindow(samples, sampleRate, maxSeconds);
  // Check whether the best continuous window already has strong speech duty; if sparse, gather cleanest 2.5s regions
  const frameLen = Math.max(64, Math.floor(sampleRate * 0.03));
  let active = 0;
  let total = 0;
  for (let p = 0; p < bestContinuous.length; p += frameLen) {
    const end = Math.min(bestContinuous.length, p + frameLen);
    let sq = 0;
    for (let i = p; i < end; i++) sq += bestContinuous[i] * bestContinuous[i];
    if (Math.sqrt(sq / Math.max(1, end - p)) > 0.015) active++;
    total++;
  }
  if (active / Math.max(1, total) >= 0.52) {
    return bestContinuous;
  }

  const subLen = Math.floor(sampleRate * 2.5);
  const scored: Array<{ start: number; score: number }> = [];
  for (let start = 0; start + subLen <= samples.length; start += subLen) {
    const score = scoreWindowCleanliness(samples, start, subLen, sampleRate);
    if (score > 2) scored.push({ start, score });
  }
  if (scored.length === 0) return bestContinuous;
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, Math.max(1, Math.floor(maxSamples / subLen)));
  chosen.sort((a, b) => a.start - b.start);
  return concatFloat32WithCrossfade(
    chosen.map((c) => samples.slice(c.start, c.start + subLen)),
    sampleRate,
    0.05,
    12
  );
}

export function encodeFloat32PcmToWavBytes(
  samples: Float32Array,
  sampleRate = 24000
): Uint8Array {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(off + i, str.charCodeAt(i));
    }
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    off += 2;
  }
  return new Uint8Array(buf);
}

// ============================================================================
// SENTENCEPIECE UNIGRAM PARSER & VITERBI TOKENIZER (FOR POCKET TTS HI & EN)
// ============================================================================

interface SpmPiece {
  id: number;
  piece: string;
  score: number;
  type: number;
}

class SentencePieceUnigramTokenizer {
  private readonly pieceToId = new Map<string, number>();
  private readonly byteToId = new Map<number, number>();
  private readonly pieces: SpmPiece[] = [];
  private readonly unkId: number = 0;
  private readonly maxPieceCharLen: number = 1;
  private readonly normalizerName: string = "";

  constructor(modelBytes: Uint8Array) {
    let off = 0;
    const readVarint = (): number => {
      let res = 0n;
      let shift = 0n;
      while (off < modelBytes.length) {
        const b = modelBytes[off++];
        res |= BigInt(b & 0x7f) << shift;
        if (!(b & 0x80)) break;
        shift += 7n;
      }
      return Number(res);
    };
    const decoder = new TextDecoder("utf-8");
    const view = new DataView(modelBytes.buffer, modelBytes.byteOffset, modelBytes.byteLength);

    let maxLen = 1;
    while (off < modelBytes.length) {
      const tag = readVarint();
      const fn = tag >> 3;
      const wt = tag & 7;
      if (fn === 1 && wt === 2) {
        const len = readVarint();
        const end = off + len;
        let piece = "";
        let score = 0;
        let type = 1;
        while (off < end) {
          const pt = readVarint();
          const pfn = pt >> 3;
          const pwt = pt & 7;
          if (pfn === 1 && pwt === 2) {
            const l = readVarint();
            piece = decoder.decode(modelBytes.subarray(off, off + l));
            off += l;
          } else if (pfn === 2 && pwt === 5) {
            score = view.getFloat32(off, true);
            off += 4;
          } else if (pfn === 3 && pwt === 0) {
            type = readVarint();
          } else if (pwt === 2) {
            const l = readVarint();
            off += l;
          } else if (pwt === 0) {
            readVarint();
          } else if (pwt === 1) {
            off += 8;
          } else if (pwt === 5) {
            off += 4;
          }
        }
        const id = this.pieces.length;
        this.pieces.push({ id, piece, score, type });
        if (type === 2) {
          this.unkId = id;
        } else if (type === 6) {
          const m = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece);
          if (m) {
            this.byteToId.set(parseInt(m[1], 16), id);
          }
        } else if (type === 1 || type === 4) {
          this.pieceToId.set(piece, id);
          const charLen = Array.from(piece).length;
          if (charLen > maxLen) maxLen = charLen;
        }
      } else if (fn === 3 && wt === 2) {
        const len = readVarint();
        const end = off + len;
        while (off < end) {
          const pt = readVarint();
          const pfn = pt >> 3;
          const pwt = pt & 7;
          if (pfn === 1 && pwt === 2) {
            const l = readVarint();
            this.normalizerName = decoder.decode(modelBytes.subarray(off, off + l));
            off += l;
          } else if (pwt === 2) {
            const l = readVarint();
            off += l;
          } else if (pwt === 0) {
            readVarint();
          } else {
            break;
          }
        }
      } else if (wt === 2) {
        const l = readVarint();
        off += l;
      } else if (wt === 0) {
        readVarint();
      } else if (wt === 1) {
        off += 8;
      } else if (wt === 5) {
        off += 4;
      } else {
        break;
      }
    }
    this.maxPieceCharLen = maxLen;
  }

  encode(rawText: string): number[] {
    let text = rawText.trim().replace(/\s+/g, " ");
    if (!text) return [];
    if (this.normalizerName.includes("nfkc")) {
      text = text.normalize("NFKC");
    }
    const normalized = `\u2581${text.replace(/ /g, "\u2581")}`;
    const chars = Array.from(normalized);
    const n = chars.length;

    const bestScore = new Float64Array(n + 1).fill(-1e18);
    const bestPrev = new Int32Array(n + 1).fill(-1);
    const bestId = new Int32Array(n + 1).fill(this.unkId);
    const bestBytes = new Array<number[] | null>(n + 1).fill(null);
    bestScore[0] = 0;

    const utf8Encoder = new TextEncoder();

    for (let start = 0; start < n; start++) {
      if (bestScore[start] <= -1e17) continue;
      let substr = "";
      let matchedAny = false;
      const maxEnd = Math.min(n, start + this.maxPieceCharLen);
      for (let end = start + 1; end <= maxEnd; end++) {
        substr += chars[end - 1];
        const id = this.pieceToId.get(substr);
        if (id !== undefined) {
          matchedAny = true;
          const piece = this.pieces[id];
          const candScore = bestScore[start] + piece.score;
          if (candScore > bestScore[end]) {
            bestScore[end] = candScore;
            bestPrev[end] = start;
            bestId[end] = id;
            bestBytes[end] = null;
          }
        }
      }

      if (!matchedAny) {
        const ch = chars[start];
        const rawBytes = utf8Encoder.encode(ch);
        let fallbackIds: number[] | null = null;
        if (this.byteToId.size > 0) {
          const byteIds: number[] = [];
          let allMapped = true;
          for (const b of rawBytes) {
            const bid = this.byteToId.get(b);
            if (bid === undefined) {
              allMapped = false;
              break;
            }
            byteIds.push(bid);
          }
          if (allMapped) fallbackIds = byteIds;
        }
        const candScore = bestScore[start] - 25.0 * rawBytes.length;
        if (candScore > bestScore[start + 1]) {
          bestScore[start + 1] = candScore;
          bestPrev[start + 1] = start;
          bestId[start + 1] = this.unkId;
          bestBytes[start + 1] = fallbackIds;
        }
      }
    }

    const out: number[] = [];
    let pos = n;
    while (pos > 0) {
      const prev = bestPrev[pos];
      if (prev < 0) break;
      const bytesFallback = bestBytes[pos];
      if (bytesFallback) {
        for (let k = bytesFallback.length - 1; k >= 0; k--) {
          out.push(bytesFallback[k]);
        }
      } else {
        out.push(bestId[pos]);
      }
      pos = prev;
    }
    out.reverse();
    return out;
  }
}

// ============================================================================
// POCKET TTS ONNX ENGINE (HINDI INT4 · 107 MB | ENGLISH INT8 · 140 MB)
// ============================================================================

interface PocketManifestEntry {
  dtype: "float32" | "int64" | "bool";
  fill: "zeros" | "ones" | "nan" | "empty";
  input_name: string;
  output_name: string;
  shape: number[];
}

interface PocketBundleConfig {
  conditioning_dim: number;
  latent_dim: number;
  frame_rate: number;
  sample_rate: number;
  samples_per_frame: number;
  max_token_per_chunk: number;
  insert_bos_before_voice: boolean;
  pad_with_spaces_for_short_inputs: boolean;
  model_recommended_frames_after_eos: number | null;
  remove_semicolons?: boolean;
  flow_lm_state_manifest: Record<string, PocketManifestEntry>;
  mimi_state_manifest: Record<string, PocketManifestEntry>;
}

interface CachedPocketModel {
  bundle: PocketBundleConfig;
  tokenizer: SentencePieceUnigramTokenizer;
  bosBeforeVoice: Float32Array;
  mimiEncoder: ort.InferenceSession;
  textConditioner: ort.InferenceSession;
  flowLmMain: ort.InferenceSession;
  flowLmFlow: ort.InferenceSession;
  mimiDecoder: ort.InferenceSession;
  provider: "webgpu" | "wasm";
}

const pocketModelCache = new Map<string, CachedPocketModel>();
const pocketVoiceLatentCache = new Map<string, { data: Float32Array; dims: number[] }>();

function parseNpyFloat32(bytes: Uint8Array): { data: Float32Array; shape: number[] } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = bytes[6];
  const hdrLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const hdrStart = major === 1 ? 10 : 12;
  const hdrStr = new TextDecoder().decode(bytes.subarray(hdrStart, hdrStart + hdrLen));
  const shapeMatch = /'shape':\s*\(([^)]*)\)/.exec(hdrStr);
  const shape = shapeMatch
    ? shapeMatch[1]
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => !Number.isNaN(n))
    : [];
  const dataStart = hdrStart + hdrLen;
  const raw = bytes.subarray(dataStart);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return {
    data: new Float32Array(copy.buffer),
    shape,
  };
}

function initPocketStateFromManifest(
  manifest: Record<string, PocketManifestEntry>
): Record<string, ort.Tensor> {
  const state: Record<string, ort.Tensor> = {};
  for (const entry of Object.values(manifest)) {
    const shape = entry.shape;
    const total = shape.length === 0 ? 1 : shape.reduce((a, b) => a * b, 1);
    if (entry.fill === "empty" || total === 0) {
      if (entry.dtype === "int64") {
        state[entry.input_name] = new ort.Tensor("int64", new BigInt64Array(0), shape);
      } else if (entry.dtype === "bool") {
        state[entry.input_name] = new ort.Tensor("bool", new Uint8Array(0), shape);
      } else {
        state[entry.input_name] = new ort.Tensor("float32", new Float32Array(0), shape);
      }
      continue;
    }

    if (entry.dtype === "bool") {
      const arr = new Uint8Array(total);
      if (entry.fill === "ones") arr.fill(1);
      state[entry.input_name] = new ort.Tensor("bool", arr, shape);
    } else if (entry.dtype === "int64") {
      const arr = new BigInt64Array(total);
      if (entry.fill === "ones") arr.fill(1n);
      state[entry.input_name] = new ort.Tensor("int64", arr, shape);
    } else {
      const arr = new Float32Array(total);
      if (entry.fill === "nan") arr.fill(NaN);
      else if (entry.fill === "ones") arr.fill(1);
      state[entry.input_name] = new ort.Tensor("float32", arr, shape);
    }
  }
  return state;
}

function updatePocketStateFromOutputs(
  manifest: Record<string, PocketManifestEntry>,
  outputs: ort.InferenceSession.OnnxValueMapType,
  state: Record<string, ort.Tensor>
): void {
  for (const entry of Object.values(manifest)) {
    const nextTensor = outputs[entry.output_name];
    if (nextTensor) {
      state[entry.input_name] = nextTensor;
    }
  }
}

async function createOrtSessionFromBytes(
  modelBytes: Uint8Array,
  preferWebGpu: boolean,
  externalData?: Array<{ path: string; data: Uint8Array }>
): Promise<{ session: ort.InferenceSession; provider: "webgpu" | "wasm" }> {
  const opts: ort.InferenceSession.SessionOptions = {
    executionProviders: preferWebGpu ? ["webgpu", "wasm"] : ["wasm"],
  };
  if (externalData && externalData.length > 0) {
    (opts as unknown as { externalData: Array<{ path: string; data: Uint8Array }> }).externalData =
      externalData;
  }
  try {
    const session = await ort.InferenceSession.create(modelBytes, opts);
    return { session, provider: preferWebGpu ? "webgpu" : "wasm" };
  } catch (err) {
    if (preferWebGpu) {
      const fallbackOpts: ort.InferenceSession.SessionOptions = {
        executionProviders: ["wasm"],
      };
      if (externalData && externalData.length > 0) {
        (
          fallbackOpts as unknown as { externalData: Array<{ path: string; data: Uint8Array }> }
        ).externalData = externalData;
      }
      const session = await ort.InferenceSession.create(modelBytes, fallbackOpts);
      return { session, provider: "wasm" };
    }
    throw err;
  }
}

function splitPocketChunks(text: string, maxCharsPerChunk = 180): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const sentences = clean
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let acc = "";
  for (const s of sentences) {
    if (acc && `${acc} ${s}`.length > maxCharsPerChunk) {
      chunks.push(acc);
      acc = s;
    } else {
      acc = acc ? `${acc} ${s}` : s;
    }
  }
  if (acc) chunks.push(acc);
  return chunks.length > 0 ? chunks : [clean];
}

function createSeededNormalNoise(seed: number, length: number, std = 0.7): Float32Array {
  // Deterministic Box-Muller PRNG for stable zero-shot synthesis
  let s = (seed >>> 0) || 1337;
  const nextRand = () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return Math.max(1e-7, s / 4294967296);
  };
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 2) {
    const u1 = nextRand();
    const u2 = nextRand();
    const r = Math.sqrt(-2 * Math.log(u1)) * std;
    const theta = 2 * Math.PI * u2;
    out[i] = r * Math.cos(theta);
    if (i + 1 < length) out[i + 1] = r * Math.sin(theta);
  }
  return out;
}

async function loadPocketModel(
  modelId: "browser-pocket-hindi" | "browser-pocket-english",
  onProgress?: BrowserProgressCallback,
  signal?: AbortSignal
): Promise<CachedPocketModel> {
  const cached = pocketModelCache.get(modelId);
  if (cached) return cached;

  const spec = BROWSER_CLONE_MODELS[modelId];
  const downloaded: Record<string, Uint8Array> = {};
  const totalBytesAll = spec.artifacts.reduce((acc, a) => acc + a.approxBytes, 0);
  let completedBytes = 0;

  for (const art of spec.artifacts) {
    throwIfAborted(signal);
    const bytes = await fetchCachedModelBytes(
      art.url,
      art.fileName,
      art.approxBytes,
      (loaded, total, fromCache) => {
        const overall = completedBytes + loaded;
        const pct = Math.min(82, Math.round((overall / Math.max(totalBytesAll, overall)) * 82));
        onProgress?.({
          phase: "downloading",
          modelId,
          fileName: art.fileName,
          loadedBytes: overall,
          totalBytes: Math.max(totalBytesAll, total),
          percent: pct,
          detail: fromCache
            ? `Loaded ${art.fileName} from browser offline cache`
            : `Downloading ${art.fileName} (${(loaded / 1024 / 1024).toFixed(1)} MB)...`,
        });
      },
      signal
    );
    downloaded[art.fileName] = bytes;
    completedBytes += bytes.byteLength;
  }

  throwIfAborted(signal);
  onProgress?.({
    phase: "initializing",
    modelId,
    percent: 85,
    detail: `Compiling ${spec.name} ONNX WASM sessions...`,
  });

  const bundle = JSON.parse(
    new TextDecoder().decode(downloaded["bundle.json"])
  ) as PocketBundleConfig;
  const tokenizer = new SentencePieceUnigramTokenizer(downloaded["tokenizer.model"]);
  const bosNpy = parseNpyFloat32(downloaded["bos_before_voice.npy"]);

  const flowMainKey =
    downloaded["flow_lm_main_int4.onnx"] ? "flow_lm_main_int4.onnx" : "flow_lm_main_int8.onnx";

  const [mimiEncoderRes, textCondRes, flowMainRes, flowHeadRes, mimiDecoderRes] =
    await Promise.all([
      createOrtSessionFromBytes(downloaded["mimi_encoder_int8.onnx"], false),
      createOrtSessionFromBytes(downloaded["text_conditioner.onnx"], false),
      createOrtSessionFromBytes(downloaded[flowMainKey], false),
      createOrtSessionFromBytes(downloaded["flow_lm_flow_int8.onnx"], false),
      createOrtSessionFromBytes(downloaded["mimi_decoder_int8.onnx"], false),
    ]);

  const entry: CachedPocketModel = {
    bundle,
    tokenizer,
    bosBeforeVoice: bosNpy.data,
    mimiEncoder: mimiEncoderRes.session,
    textConditioner: textCondRes.session,
    flowLmMain: flowMainRes.session,
    flowLmFlow: flowHeadRes.session,
    mimiDecoder: mimiDecoderRes.session,
    provider: "wasm",
  };
  pocketModelCache.set(modelId, entry);
  return entry;
}

export async function synthesizePocketTtsBrowser(
  params: BrowserSynthesisParams
): Promise<BrowserSynthesisResult> {
  const started = performance.now();
  configureOrtEnv(params.ortWasmBaseUrl);
  const modelId =
    params.modelId === "browser-pocket-english"
      ? "browser-pocket-english"
      : "browser-pocket-hindi";
  const spec = BROWSER_CLONE_MODELS[modelId];
  const warnings: string[] = [];

  const model = await loadPocketModel(modelId, params.onProgress, params.signal);
  throwIfAborted(params.signal);

  const refDecoded = decodeWavBytesToMonoFloat32(params.referenceWavBytes);
  const ref24kRaw = resampleLinearPcm(refDecoded.samples, refDecoded.sampleRate, 24000);
  const ref24k = selectCleanSpeechSegments(ref24kRaw, 24000, 12);
  const refHash = `${modelId}:${hashBytesFast(params.referenceWavBytes)}`;

  let voiceCond = pocketVoiceLatentCache.get(refHash);
  if (!voiceCond) {
    params.onProgress?.({
      phase: "encoding-reference",
      modelId,
      percent: 88,
      detail: "Extracting Mimi speaker acoustic conditioning from reference audio...",
    });
    const audioTensor = new ort.Tensor("float32", ref24k, [1, 1, ref24k.length]);
    const encOut = await model.mimiEncoder.run({ audio: audioTensor });
    const latentsTensor = encOut.latents || encOut[model.mimiEncoder.outputNames[0]];
    voiceCond = {
      data: new Float32Array(latentsTensor.data as Float32Array),
      dims: [...latentsTensor.dims],
    };
    tryDisposeTensor(audioTensor);
    tryDisposeTensor(latentsTensor);
    pocketVoiceLatentCache.set(refHash, voiceCond);
  }

  let inputText = params.text.trim();
  if (model.bundle.remove_semicolons) {
    inputText = inputText.replace(/;/g, ",");
  }
  if (modelId === "browser-pocket-hindi" && /[A-Za-z]{3,}/.test(inputText) && !/[\u0900-\u097F]/.test(inputText)) {
    warnings.push(
      "Pocket TTS Hindi uses a Devanagari Unigram vocabulary (3,986 Devanagari pieces). Convert Roman Hinglish words to Devanagari (Preview Devanagari button) or switch to WebGPU Chatterbox Multilingual for raw Latin Hinglish."
    );
  }

  const chunks = splitPocketChunks(inputText, 165);
  const pcmSegments: Float32Array[] = [];
  const latentDim = model.bundle.latent_dim || 32;
  const condDim = model.bundle.conditioning_dim || 1024;
  const lsdSteps = Math.max(1, Math.min(4, params.lsdSteps ?? 3));
  const noiseTemp = Math.max(0.0, Math.min(0.95, params.temperature ?? 0.65));
  const extraAfterEos = model.bundle.model_recommended_frames_after_eos ?? 2;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    throwIfAborted(params.signal);
    const chunkText =
      chunks[cIdx].length < 18 && model.bundle.pad_with_spaces_for_short_inputs
        ? `   ${chunks[cIdx]}   `
        : chunks[cIdx];

    const tokenIds = model.tokenizer.encode(chunkText);
    if (tokenIds.length === 0) continue;

    params.onProgress?.({
      phase: "synthesizing",
      modelId,
      percent: Math.min(96, 89 + Math.round(((cIdx + 0.3) / chunks.length) * 7)),
      detail: `Generating cloned speech chunk ${cIdx + 1}/${chunks.length} (${tokenIds.length} tokens)...`,
    });

    const tokenIdsTensor = new ort.Tensor(
      "int64",
      BigInt64Array.from(tokenIds.map((t) => BigInt(t))),
      [1, tokenIds.length]
    );
    const txtOut = await model.textConditioner.run({ token_ids: tokenIdsTensor });
    tryDisposeTensor(tokenIdsTensor);
    const txtEmbTensor = txtOut.embeddings || txtOut[model.textConditioner.outputNames[0]];

    const flowState = initPocketStateFromManifest(model.bundle.flow_lm_state_manifest);
    const mimiState = initPocketStateFromManifest(model.bundle.mimi_state_manifest);

    // Build combined conditioning: optional BOS + reference Mimi latents + text embeddings
    const bosLen = model.bundle.insert_bos_before_voice
      ? Math.floor(model.bosBeforeVoice.length / condDim)
      : 0;
    const voiceFrames = voiceCond.dims[1] || Math.floor(voiceCond.data.length / condDim);

    const voicePlusBos = new Float32Array((bosLen + voiceFrames) * condDim);
    if (bosLen > 0) {
      voicePlusBos.set(model.bosBeforeVoice, 0);
    }
    voicePlusBos.set(voiceCond.data, bosLen * condDim);

    const emptySeq = new ort.Tensor("float32", new Float32Array(0), [1, 0, latentDim]);
    const emptyText = new ort.Tensor("float32", new Float32Array(0), [1, 0, condDim]);
    const voiceTensor = new ort.Tensor("float32", voicePlusBos, [1, bosLen + voiceFrames, condDim]);

    // Step 1: Voice prompt forward
    const prevFlow1 = { ...flowState };
    const voiceStep = await model.flowLmMain.run({
      sequence: emptySeq,
      text_embeddings: voiceTensor,
      ...flowState,
    });
    updatePocketStateFromOutputs(model.bundle.flow_lm_state_manifest, voiceStep, flowState);
    tryDisposeTensor(voiceTensor);
    for (const [k, oldT] of Object.entries(prevFlow1)) {
      if (flowState[k] !== oldT) tryDisposeTensor(oldT);
    }

    // Step 2: Text conditioning forward
    const prevFlow2 = { ...flowState };
    const textStep = await model.flowLmMain.run({
      sequence: emptySeq,
      text_embeddings: txtEmbTensor,
      ...flowState,
    });
    updatePocketStateFromOutputs(model.bundle.flow_lm_state_manifest, textStep, flowState);
    tryDisposeTensor(txtEmbTensor);
    for (const [k, oldT] of Object.entries(prevFlow2)) {
      if (flowState[k] !== oldT) tryDisposeTensor(oldT);
    }

    // Step 3: Autoregressive flow-matching latent generation + Mimi decoding
    const maxFrames = Math.min(260, Math.max(38, Math.round(tokenIds.length * 4.5) + 25));
    const chunkFrames: Float32Array[] = [];
    let currentSeq = new Float32Array(latentDim).fill(NaN);
    let eosTriggered = false;
    let remainingAfterEos = extraAfterEos;

    for (let step = 0; step < maxFrames; step++) {
      if (step % 4 === 0) throwIfAborted(params.signal);

      const seqTensor = new ort.Tensor("float32", currentSeq, [1, 1, latentDim]);
      const prevFlowStep = { ...flowState };
      const mainOut = await model.flowLmMain.run({
        sequence: seqTensor,
        text_embeddings: emptyText,
        ...flowState,
      });
      tryDisposeTensor(seqTensor);
      updatePocketStateFromOutputs(model.bundle.flow_lm_state_manifest, mainOut, flowState);
      for (const [k, oldT] of Object.entries(prevFlowStep)) {
        if (flowState[k] !== oldT) tryDisposeTensor(oldT);
      }

      const condTensor = mainOut.conditioning;
      const eosLogit = Number((mainOut.eos_logit.data as Float32Array)[0]);
      tryDisposeTensor(mainOut.eos_logit);
      if (!eosTriggered && eosLogit > -4.0 && step >= 6) {
        eosTriggered = true;
      }

      // LSD Flow ODE integration (x starts from Gaussian noise temp and integrates s -> t)
      let xArr: Float32Array =
        noiseTemp > 0.01
          ? createSeededNormalNoise(step * 7919 + cIdx * 101 + 17, latentDim, noiseTemp)
          : new Float32Array(latentDim);

      const dt = 1.0 / lsdSteps;
      for (let k = 0; k < lsdSteps; k++) {
        const sVal = k / lsdSteps;
        const tVal = (k + 1) / lsdSteps;
        const sTensor = new ort.Tensor("float32", Float32Array.from([sVal]), [1, 1]);
        const tTensor = new ort.Tensor("float32", Float32Array.from([tVal]), [1, 1]);
        const xTensor = new ort.Tensor("float32", xArr, [1, latentDim]);
        const flowOut = await model.flowLmFlow.run({
          c: condTensor,
          s: sTensor,
          t: tTensor,
          x: xTensor,
        });
        tryDisposeTensor(sTensor);
        tryDisposeTensor(tTensor);
        tryDisposeTensor(xTensor);
        const dirTensor = flowOut.flow_dir || flowOut[model.flowLmFlow.outputNames[0]];
        const vel = dirTensor.data as Float32Array;
        const nextX = new Float32Array(latentDim);
        for (let i = 0; i < latentDim; i++) {
          nextX[i] = xArr[i] + vel[i] * dt;
        }
        tryDisposeTensor(dirTensor);
        xArr = nextX;
      }
      tryDisposeTensor(condTensor);

      const latTensor = new ort.Tensor("float32", xArr, [1, 1, latentDim]);
      const prevMimiStep = { ...mimiState };
      const decOut = await model.mimiDecoder.run({
        latent: latTensor,
        ...mimiState,
      });
      tryDisposeTensor(latTensor);
      updatePocketStateFromOutputs(model.bundle.mimi_state_manifest, decOut, mimiState);
      for (const [k, oldT] of Object.entries(prevMimiStep)) {
        if (mimiState[k] !== oldT) tryDisposeTensor(oldT);
      }

      const audioTensor = decOut.audio_frame || decOut[model.mimiDecoder.outputNames[0]];
      const audioFrame = audioTensor.data as Float32Array;
      chunkFrames.push(new Float32Array(audioFrame));
      tryDisposeTensor(audioTensor);
      currentSeq = new Float32Array(xArr);

      if (eosTriggered) {
        if (remainingAfterEos <= 0) break;
        remainingAfterEos--;
      }
    }

    tryDisposeTensor(emptySeq);
    tryDisposeTensor(emptyText);
    for (const t of Object.values(flowState)) tryDisposeTensor(t);
    for (const t of Object.values(mimiState)) tryDisposeTensor(t);

    const totalChunkSamples = chunkFrames.reduce((acc, f) => acc + f.length, 0);
    const chunkPcm = new Float32Array(totalChunkSamples);
    let writeOff = 0;
    for (const f of chunkFrames) {
      chunkPcm.set(f, writeOff);
      writeOff += f.length;
    }
    pcmSegments.push(applyEdgeTaper(chunkPcm, 24000, 12));
  }

  const fullPcm = concatFloat32WithCrossfade(pcmSegments, 24000, 0.16, 12);

  // Gentle anti-clipping headroom normalization (-1 dBFS) & non-silent integrity guard
  let peak = 0;
  for (let i = 0; i < fullPcm.length; i++) {
    const a = Math.abs(fullPcm[i]);
    if (a > peak) peak = a;
  }
  if (fullPcm.length < 240 || peak < 1e-4) {
    throw new Error(
      `${spec.name} produced silent output for this script/reference pair. Verify script language matches the selected model or switch to Chatterbox Multilingual.`
    );
  }
  if (peak > 0.92) {
    const scale = 0.89 / peak;
    for (let i = 0; i < fullPcm.length; i++) {
      fullPcm[i] *= scale;
    }
  }

  const wavBytes = encodeFloat32PcmToWavBytes(fullPcm, 24000);
  const durationSec = Number((fullPcm.length / 24000).toFixed(2));
  const elapsedMs = Math.round(performance.now() - started);

  params.onProgress?.({
    phase: "complete",
    modelId,
    percent: 100,
    detail: `Generated ${durationSec}s of cloned speech in ${(elapsedMs / 1000).toFixed(1)}s`,
  });

  return {
    wavBytes,
    pcmFloat32: fullPcm,
    sampleRate: 24000,
    durationSec,
    elapsedMs,
    executionProvider: model.provider,
    modelId,
    modelLabel: spec.name,
    languageUsed: modelId === "browser-pocket-hindi" ? "hi" : "en",
    warnings,
  };
}

// ============================================================================
// CHATTERBOX MULTILINGUAL ONNX ENGINE (WEBGPU / WASM · 23 LANGUAGES · MIT)
// ============================================================================

const CB_EXAGGERATION_BOUNDARY = 6563n;
const CB_LANGUAGE_BOS = 255n;
const CB_EOS_BOUNDARY = 0n;
const CB_START_SPEECH = 6561n;
const CB_STOP_SPEECH = 6562n;
const CB_SILENCE_TOKEN = 4299n;
const CB_NUM_LAYERS = 30;
const CB_NUM_KV_HEADS = 16;
const CB_HEAD_DIM = 64;

interface CachedChatterboxSessions {
  tokenizer: PreTrainedTokenizer;
  embedTokens: ort.InferenceSession;
  speechEncoder: ort.InferenceSession | null;
  speechEncoderBytes: { onnx: Uint8Array; data: Uint8Array };
  languageModel: ort.InferenceSession;
  conditionalDecoder: ort.InferenceSession;
  provider: "webgpu" | "wasm";
}

interface CachedChatterboxSpeaker {
  audioFeatures: { data: Float32Array; dims: number[] };
  audioTokens: { data: BigInt64Array; dims: number[] };
  speakerEmbeddings: { data: Float32Array; dims: number[] };
  speakerFeatures: { data: Float32Array; dims: number[] };
}

let chatterboxCache: CachedChatterboxSessions | null = null;
const chatterboxSpeakerCache = new Map<string, CachedChatterboxSpeaker>();

function applyRepetitionPenaltyAndSample(
  logits: Float32Array,
  generatedTokens: number[],
  penalty: number,
  temperature: number,
  topP: number,
  seed: number
): number {
  const vocabSize = logits.length;
  const adjusted = new Float32Array(logits);

  if (penalty > 1.0 && generatedTokens.length > 0) {
    const seen = new Set(generatedTokens);
    for (const id of seen) {
      if (id >= 0 && id < vocabSize) {
        adjusted[id] = adjusted[id] < 0 ? adjusted[id] * penalty : adjusted[id] / penalty;
      }
    }
  }

  // Greedy argmax when temperature is ultra-low
  if (temperature <= 0.05) {
    let bestId = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < vocabSize; i++) {
      if (adjusted[i] > bestVal) {
        bestVal = adjusted[i];
        bestId = i;
      }
    }
    return bestId;
  }

  // Softmax with temperature
  let maxLogit = -Infinity;
  for (let i = 0; i < vocabSize; i++) {
    const v = adjusted[i] / temperature;
    adjusted[i] = v;
    if (v > maxLogit) maxLogit = v;
  }

  const probs = new Float32Array(vocabSize);
  let sumExp = 0;
  for (let i = 0; i < vocabSize; i++) {
    const e = Math.exp(adjusted[i] - maxLogit);
    probs[i] = e;
    sumExp += e;
  }
  const invSum = 1 / Math.max(1e-12, sumExp);
  const topCandidates: Array<{ id: number; p: number }> = [];
  for (let i = 0; i < vocabSize; i++) {
    const p = probs[i] * invSum;
    if (p > 1e-5) topCandidates.push({ id: i, p });
  }
  topCandidates.sort((a, b) => b.p - a.p);

  let cum = 0;
  const nucleus: Array<{ id: number; p: number }> = [];
  for (const c of topCandidates) {
    nucleus.push(c);
    cum += c.p;
    if (cum >= topP && nucleus.length >= 1) break;
  }

  // Seeded uniform sample across nucleus
  const s = (Math.imul(1664525, seed >>> 0) + 1013904223) >>> 0;
  const target = (s / 4294967296) * cum;
  let acc = 0;
  for (const c of nucleus) {
    acc += c.p;
    if (acc >= target) return c.id;
  }
  return nucleus[0]?.id ?? Number(CB_STOP_SPEECH);
}

async function loadChatterboxSessions(
  preferWebGpu: boolean,
  onProgress?: BrowserProgressCallback,
  signal?: AbortSignal
): Promise<CachedChatterboxSessions> {
  if (chatterboxCache) return chatterboxCache;

  const modelId: BrowserCloneModelId = "browser-chatterbox-multilingual";
  const spec = BROWSER_CLONE_MODELS[modelId];
  const files: Record<string, Uint8Array> = {};
  const totalApprox = spec.artifacts.reduce((acc, a) => acc + a.approxBytes, 0);
  let downloadedSoFar = 0;

  for (const art of spec.artifacts) {
    throwIfAborted(signal);
    const bytes = await fetchCachedModelBytes(
      art.url,
      art.fileName,
      art.approxBytes,
      (loaded, total, fromCache) => {
        const overall = downloadedSoFar + loaded;
        const pct = Math.min(78, Math.round((overall / Math.max(totalApprox, overall)) * 78));
        onProgress?.({
          phase: "downloading",
          modelId,
          fileName: art.fileName,
          loadedBytes: overall,
          totalBytes: Math.max(totalApprox, total),
          percent: pct,
          detail: fromCache
            ? `Loaded ${art.fileName} from offline browser cache`
            : `Downloading ${art.fileName} (${(loaded / 1024 / 1024).toFixed(0)} MB)...`,
        });
      },
      signal
    );
    files[art.fileName] = bytes;
    downloadedSoFar += bytes.byteLength;
  }

  throwIfAborted(signal);
  onProgress?.({
    phase: "initializing",
    modelId,
    percent: 82,
    detail: `Initializing Chatterbox Multilingual (${preferWebGpu ? "WebGPU" : "WASM"})...`,
  });

  const tokenizerJSON = JSON.parse(new TextDecoder().decode(files["tokenizer.json"]));
  const tokenizerConfig = JSON.parse(new TextDecoder().decode(files["tokenizer_config.json"]));
  const tokenizer = new PreTrainedTokenizer(tokenizerJSON, tokenizerConfig);

  const [embedRes, lmRes, decRes] = await Promise.all([
    createOrtSessionFromBytes(files["embed_tokens.onnx"], preferWebGpu, [
      { path: "embed_tokens.onnx_data", data: files["embed_tokens.onnx_data"] },
    ]),
    createOrtSessionFromBytes(files["language_model_q4.onnx"], preferWebGpu, [
      { path: "language_model_q4.onnx_data", data: files["language_model_q4.onnx_data"] },
    ]),
    createOrtSessionFromBytes(files["conditional_decoder.onnx"], preferWebGpu, [
      { path: "conditional_decoder.onnx_data", data: files["conditional_decoder.onnx_data"] },
    ]),
  ]);

  let speechEncoder: ort.InferenceSession | null = null;
  if (preferWebGpu) {
    const encRes = await createOrtSessionFromBytes(files["speech_encoder.onnx"], preferWebGpu, [
      { path: "speech_encoder.onnx_data", data: files["speech_encoder.onnx_data"] },
    ]);
    speechEncoder = encRes.session;
  }

  chatterboxCache = {
    tokenizer,
    embedTokens: embedRes.session,
    speechEncoder,
    speechEncoderBytes: {
      onnx: files["speech_encoder.onnx"],
      data: files["speech_encoder.onnx_data"],
    },
    languageModel: lmRes.session,
    conditionalDecoder: decRes.session,
    provider: lmRes.provider,
  };
  return chatterboxCache;
}

export function buildChatterboxMultilingualTokenIds(
  tokenizer: PreTrainedTokenizer,
  text: string,
  langTag: "hi" | "en"
): { inputIds: BigInt64Array; unkCount: number } {
  const prompt = `[${langTag}]${text.trim()}`;
  const rawIds = tokenizer.encode(prompt, { add_special_tokens: false }) as number[];
  const unkCount = rawIds.filter((id) => id === 1).length;
  const wrapped = [
    CB_EXAGGERATION_BOUNDARY,
    CB_LANGUAGE_BOS,
    ...rawIds.map((id) => BigInt(id)),
    CB_EOS_BOUNDARY,
    CB_START_SPEECH,
    CB_START_SPEECH,
  ];
  return {
    inputIds: BigInt64Array.from(wrapped),
    unkCount,
  };
}

export async function synthesizeChatterboxBrowser(
  params: BrowserSynthesisParams
): Promise<BrowserSynthesisResult> {
  const started = performance.now();
  configureOrtEnv(params.ortWasmBaseUrl);

  const modelId: BrowserCloneModelId = "browser-chatterbox-multilingual";
  const spec = BROWSER_CLONE_MODELS[modelId];
  const preferWebGpu = params.preferWebGpu ?? typeof (navigator as { gpu?: unknown })?.gpu !== "undefined";

  const sessions = await loadChatterboxSessions(preferWebGpu, params.onProgress, params.signal);
  throwIfAborted(params.signal);

  const refDecoded = decodeWavBytesToMonoFloat32(params.referenceWavBytes);
  const ref24kRaw = resampleLinearPcm(refDecoded.samples, refDecoded.sampleRate, 24000);
  const ref24k = selectCleanSpeechSegments(ref24kRaw, 24000, 12);
  const refKey = hashBytesFast(params.referenceWavBytes);

  let speaker = chatterboxSpeakerCache.get(refKey);
  if (!speaker) {
    params.onProgress?.({
      phase: "encoding-reference",
      modelId,
      percent: 85,
      detail: "Encoding reference speaker voice identity (Chatterbox Speech Encoder)...",
    });

    let encSession = sessions.speechEncoder;
    let transientEncoder = false;
    if (!encSession) {
      const created = await createOrtSessionFromBytes(
        sessions.speechEncoderBytes.onnx,
        sessions.provider === "webgpu",
        [{ path: "speech_encoder.onnx_data", data: sessions.speechEncoderBytes.data }]
      );
      encSession = created.session;
      transientEncoder = true;
    }

    const audioValTensor = new ort.Tensor("float32", ref24k, [1, ref24k.length]);
    const encOut = await encSession.run({ audio_values: audioValTensor });
    tryDisposeTensor(audioValTensor);
    speaker = {
      audioFeatures: {
        data: new Float32Array(encOut.audio_features.data as Float32Array),
        dims: [...encOut.audio_features.dims],
      },
      audioTokens: {
        data: new BigInt64Array(encOut.audio_tokens.data as BigInt64Array),
        dims: [...encOut.audio_tokens.dims],
      },
      speakerEmbeddings: {
        data: new Float32Array(encOut.speaker_embeddings.data as Float32Array),
        dims: [...encOut.speaker_embeddings.dims],
      },
      speakerFeatures: {
        data: new Float32Array(encOut.speaker_features.data as Float32Array),
        dims: [...encOut.speaker_features.dims],
      },
    };
    tryDisposeTensor(encOut.audio_features);
    tryDisposeTensor(encOut.audio_tokens);
    tryDisposeTensor(encOut.speaker_embeddings);
    tryDisposeTensor(encOut.speaker_features);
    chatterboxSpeakerCache.set(refKey, speaker);

    if (transientEncoder) {
      await (encSession as unknown as { release?: () => Promise<void> }).release?.().catch(() => {});
    }
  }

  const textChunks = splitPocketChunks(params.text, 160);
  const chunkWaveforms: Float32Array[] = [];
  let totalUnk = 0;
  let lastLangUsed: "hi" | "en" =
    params.language === "hi" || params.language === "hinglish" || /[\u0900-\u097F]/.test(params.text)
      ? "hi"
      : "en";

  const speakerEmbTensor = new ort.Tensor(
    "float32",
    speaker.speakerEmbeddings.data,
    speaker.speakerEmbeddings.dims
  );
  const speakerFeatTensor = new ort.Tensor(
    "float32",
    speaker.speakerFeatures.data,
    speaker.speakerFeatures.dims
  );

  try {
    for (let cIdx = 0; cIdx < textChunks.length; cIdx++) {
      throwIfAborted(params.signal);
      const chunkText = textChunks[cIdx];
      const langTag: "hi" | "en" =
        params.language === "hi"
          ? "hi"
          : params.language === "en"
            ? "en"
            : /[\u0900-\u097F]/.test(chunkText) ||
                /\b(hai|hain|nahi|kya|aur|main|hum|aap|yeh|woh|bhai|dost|yaar|accha|theek|abhi|phir|lekin|kyunki)\b/i.test(
                  chunkText
                )
              ? "hi"
              : "en";
      lastLangUsed = langTag;

      const { inputIds, unkCount } = buildChatterboxMultilingualTokenIds(
        sessions.tokenizer,
        chunkText,
        langTag
      );
      totalUnk += unkCount;

      const posList: bigint[] = [];
      let posCounter = 0n;
      for (let i = 0; i < inputIds.length; i++) {
        if (inputIds[i] >= CB_START_SPEECH) {
          posList.push(0n);
        } else {
          posList.push(posCounter++);
        }
      }

      const embedInputs: Record<string, ort.Tensor> = {
        input_ids: new ort.Tensor("int64", inputIds, [1, inputIds.length]),
      };
      if (sessions.embedTokens.inputNames.includes("position_ids")) {
        embedInputs.position_ids = new ort.Tensor("int64", BigInt64Array.from(posList), [
          1,
          posList.length,
        ]);
      }
      if (sessions.embedTokens.inputNames.includes("exaggeration")) {
        embedInputs.exaggeration = new ort.Tensor(
          "float32",
          Float32Array.from([params.exaggeration ?? 0.5]),
          [1]
        );
      }

      const embedOut = await sessions.embedTokens.run(embedInputs);
      for (const t of Object.values(embedInputs)) tryDisposeTensor(t);
      const textEmbeds = embedOut.inputs_embeds || embedOut[sessions.embedTokens.outputNames[0]];
      const hiddenSize = textEmbeds.dims[2] || 1024;
      const audioFrames = speaker.audioFeatures.dims[1];
      const textFrames = textEmbeds.dims[1];
      const combinedFrames = audioFrames + textFrames;
      const combinedData = new Float32Array(combinedFrames * hiddenSize);
      combinedData.set(speaker.audioFeatures.data, 0);
      combinedData.set(textEmbeds.data as Float32Array, audioFrames * hiddenSize);
      tryDisposeTensor(textEmbeds);

      const pastKv: Record<string, ort.Tensor> = {};
      for (const name of sessions.languageModel.inputNames) {
        if (name.startsWith("past_key_values.")) {
          pastKv[name] = new ort.Tensor(
            "float32",
            new Float32Array(0),
            [1, CB_NUM_KV_HEADS, 0, CB_HEAD_DIM]
          );
        }
      }

      let currentEmbeds: ort.Tensor = new ort.Tensor("float32", combinedData, [
        1,
        combinedFrames,
        hiddenSize,
      ]);
      let totalSeqLen = combinedFrames;
      const maxSpeechTokens = Math.min(480, Math.max(80, Math.round(inputIds.length * 6.5)));
      const generatedTokens: number[] = [];
      const repetitionPenalty = params.repetitionPenalty ?? 1.2;
      const temperature = params.temperature ?? 0.7;

      for (let step = 0; step < maxSpeechTokens; step++) {
        throwIfAborted(params.signal);
        if (step % 8 === 0) {
          const chunkRatio = (cIdx + step / maxSpeechTokens) / textChunks.length;
          params.onProgress?.({
            phase: "synthesizing",
            modelId,
            percent: Math.min(95, 86 + Math.round(chunkRatio * 9)),
            detail: `Synthesizing chunk ${cIdx + 1}/${textChunks.length} (${step}/${maxSpeechTokens} tokens)...`,
          });
        }

        const maskArr = new BigInt64Array(totalSeqLen).fill(1n);
        const attentionMaskTensor = new ort.Tensor("int64", maskArr, [1, totalSeqLen]);
        const lmInputs: Record<string, ort.Tensor> = {
          inputs_embeds: currentEmbeds,
          attention_mask: attentionMaskTensor,
          ...pastKv,
        };

        const lmOut = await sessions.languageModel.run(lmInputs);
        tryDisposeTensor(currentEmbeds);
        tryDisposeTensor(attentionMaskTensor);

        for (let l = 0; l < CB_NUM_LAYERS; l++) {
          const kOut = lmOut[`present.${l}.key`];
          const vOut = lmOut[`present.${l}.value`];
          const prevK = pastKv[`past_key_values.${l}.key`];
          const prevV = pastKv[`past_key_values.${l}.value`];
          if (kOut) {
            if (prevK && prevK !== kOut) tryDisposeTensor(prevK);
            pastKv[`past_key_values.${l}.key`] = kOut;
          }
          if (vOut) {
            if (prevV && prevV !== vOut) tryDisposeTensor(prevV);
            pastKv[`past_key_values.${l}.value`] = vOut;
          }
        }

        const logitsTensor = lmOut.logits;
        const logitsShape = logitsTensor.dims;
        const vocabSize = logitsShape[logitsShape.length - 1];
        const lastTokenOffset = (logitsShape[1] - 1) * vocabSize;
        const stepLogits = (logitsTensor.data as Float32Array).subarray(
          lastTokenOffset,
          lastTokenOffset + vocabSize
        );

        const nextId = applyRepetitionPenaltyAndSample(
          stepLogits,
          generatedTokens,
          repetitionPenalty,
          temperature,
          0.95,
          step * 313 + cIdx * 97 + inputIds.length * 17 + 7
        );
        tryDisposeTensor(logitsTensor);

        if (BigInt(nextId) === CB_STOP_SPEECH || nextId === 2) {
          break;
        }
        generatedTokens.push(nextId);

        const stepEmbedInputs: Record<string, ort.Tensor> = {
          input_ids: new ort.Tensor("int64", BigInt64Array.from([BigInt(nextId)]), [1, 1]),
        };
        if (sessions.embedTokens.inputNames.includes("position_ids")) {
          stepEmbedInputs.position_ids = new ort.Tensor(
            "int64",
            BigInt64Array.from([BigInt(step + 1)]),
            [1, 1]
          );
        }
        if (sessions.embedTokens.inputNames.includes("exaggeration")) {
          stepEmbedInputs.exaggeration = new ort.Tensor(
            "float32",
            Float32Array.from([params.exaggeration ?? 0.5]),
            [1]
          );
        }
        const nextEmbOut = await sessions.embedTokens.run(stepEmbedInputs);
        for (const t of Object.values(stepEmbedInputs)) tryDisposeTensor(t);
        currentEmbeds = nextEmbOut.inputs_embeds || nextEmbOut[sessions.embedTokens.outputNames[0]];
        totalSeqLen += 1;
      }

      for (const t of Object.values(pastKv)) tryDisposeTensor(t);
      if (generatedTokens.length === 0) continue;

      throwIfAborted(params.signal);
      params.onProgress?.({
        phase: "decoding-audio",
        modelId,
        percent: Math.min(99, 95 + Math.round(((cIdx + 1) / textChunks.length) * 4)),
        detail: `Decoding chunk ${cIdx + 1}/${textChunks.length} (${generatedTokens.length} neural tokens) to 24 kHz WAV...`,
      });

      const silenceLen = 3;
      const fullSpeechTokens = new BigInt64Array(
        speaker.audioTokens.data.length + generatedTokens.length + silenceLen
      );
      fullSpeechTokens.set(speaker.audioTokens.data, 0);
      for (let i = 0; i < generatedTokens.length; i++) {
        fullSpeechTokens[speaker.audioTokens.data.length + i] = BigInt(generatedTokens[i]);
      }
      fullSpeechTokens.fill(
        CB_SILENCE_TOKEN,
        speaker.audioTokens.data.length + generatedTokens.length
      );

      const speechTokTensor = new ort.Tensor("int64", fullSpeechTokens, [1, fullSpeechTokens.length]);
      const decOut = await sessions.conditionalDecoder.run({
        speech_tokens: speechTokTensor,
        speaker_embeddings: speakerEmbTensor,
        speaker_features: speakerFeatTensor,
      });
      tryDisposeTensor(speechTokTensor);

      const waveTensor = decOut.waveform || decOut[sessions.conditionalDecoder.outputNames[0]];
      const rawWaveform = waveTensor.data as Float32Array;
      chunkWaveforms.push(new Float32Array(rawWaveform));
      tryDisposeTensor(waveTensor);
    }
  } finally {
    tryDisposeTensor(speakerEmbTensor);
    tryDisposeTensor(speakerFeatTensor);
  }

  const pcmFloat32 = concatFloat32WithCrossfade(chunkWaveforms, 24000, 0.14, 15);
  let cbPeak = 0;
  for (let i = 0; i < pcmFloat32.length; i++) {
    const a = Math.abs(pcmFloat32[i]);
    if (a > cbPeak) cbPeak = a;
  }
  if (pcmFloat32.length < 240 || cbPeak < 1e-4) {
    throw new Error(
      "Chatterbox Multilingual produced empty speech frames. Verify reference clip has clear vocals and try a clean 5–12s speech segment."
    );
  }
  const wavBytes = encodeFloat32PcmToWavBytes(pcmFloat32, 24000);
  const durationSec = Number((pcmFloat32.length / 24000).toFixed(2));
  const elapsedMs = Math.round(performance.now() - started);

  params.onProgress?.({
    phase: "complete",
    modelId,
    percent: 100,
    detail: `Generated ${durationSec}s of cloned speech via ${sessions.provider.toUpperCase()}`,
  });

  return {
    wavBytes,
    pcmFloat32,
    sampleRate: 24000,
    durationSec,
    elapsedMs,
    executionProvider: sessions.provider,
    modelId,
    modelLabel: spec.name,
    languageUsed: textChunks.length > 1 ? `multi(${lastLangUsed})` : lastLangUsed,
    warnings:
      totalUnk > 0
        ? [`${totalUnk} character(s) mapped to [UNK] in Chatterbox tokenizer.`]
        : [],
    unkTokenCount: totalUnk,
  };
}

// ============================================================================
// PUBLIC SYNTHESIS ROUTER + PRECACHE + WESPEAKER SPEAKER VERIFICATION
// ============================================================================

export async function synthesizeWithBrowserEngine(
  params: BrowserSynthesisParams
): Promise<BrowserSynthesisResult> {
  if (params.modelId === "browser-chatterbox-multilingual") {
    return synthesizeChatterboxBrowser(params);
  }
  return synthesizePocketTtsBrowser(params);
}

export async function precacheBrowserModel(
  modelId: BrowserCloneModelId,
  onProgress?: BrowserProgressCallback,
  signal?: AbortSignal
): Promise<void> {
  const spec = BROWSER_CLONE_MODELS[modelId];
  const totalApprox = spec.artifacts.reduce((acc, a) => acc + a.approxBytes, 0);
  let doneBytes = 0;

  for (const art of spec.artifacts) {
    throwIfAborted(signal);
    const bytes = await fetchCachedModelBytes(
      art.url,
      art.fileName,
      art.approxBytes,
      (loaded, total, fromCache) => {
        const overall = doneBytes + loaded;
        const pct = Math.min(99, Math.round((overall / Math.max(totalApprox, total, overall)) * 100));
        onProgress?.({
          phase: "downloading",
          modelId,
          fileName: art.fileName,
          loadedBytes: overall,
          totalBytes: Math.max(totalApprox, total),
          percent: pct,
          detail: fromCache
            ? `Verified cached ${art.fileName}`
            : `Downloading ${art.fileName} (${(loaded / 1024 / 1024).toFixed(1)} MB)...`,
        });
      },
      signal
    );
    doneBytes += bytes.byteLength;
  }

  onProgress?.({
    phase: "complete",
    modelId,
    loadedBytes: doneBytes,
    totalBytes: doneBytes,
    percent: 100,
    detail: `${spec.name} cached in browser for offline zero-shot voice cloning.`,
  });
}

let wespeakerPromise: Promise<{
  featureExtractor: Awaited<ReturnType<typeof AutoFeatureExtractor.from_pretrained>>;
  model: Awaited<ReturnType<typeof WeSpeakerResNetModel.from_pretrained>>;
}> | null = null;

export async function verifySpeakerIdentityWeSpeaker(
  referenceWavBytes: Uint8Array,
  generatedWavBytes: Uint8Array,
  ortWasmBaseUrl?: string,
  onProgress?: BrowserProgressCallback
): Promise<SpeakerVerificationResult> {
  configureOrtEnv(ortWasmBaseUrl);

  const refDecoded = decodeWavBytesToMonoFloat32(referenceWavBytes);
  const genDecoded = decodeWavBytesToMonoFloat32(generatedWavBytes);
  const ref16k = selectActiveSpeechWindow(
    resampleLinearPcm(refDecoded.samples, refDecoded.sampleRate, 16000),
    16000,
    20
  );
  const gen16k = selectActiveSpeechWindow(
    resampleLinearPcm(genDecoded.samples, genDecoded.sampleRate, 16000),
    16000,
    20
  );

  const calcRms = (arr: Float32Array) => {
    let sq = 0;
    for (let i = 0; i < arr.length; i++) sq += arr[i] * arr[i];
    return Math.sqrt(sq / Math.max(1, arr.length));
  };
  if (calcRms(ref16k) < 1e-4 || calcRms(gen16k) < 1e-4) {
    throw new Error("Cannot compute WeSpeaker embedding on silent audio.");
  }

  onProgress?.({
    phase: "verifying",
    modelId: "wespeaker-voxceleb-resnet34-LM",
    percent: 30,
    detail: "Loading WeSpeaker ResNet34 speaker verification model (~6.7 MB INT8)...",
  });

  if (!wespeakerPromise) {
    wespeakerPromise = (async () => {
      const repo = "onnx-community/wespeaker-voxceleb-resnet34-LM";
      const [featureExtractor, model] = await Promise.all([
        AutoFeatureExtractor.from_pretrained(repo),
        WeSpeakerResNetModel.from_pretrained(repo, { dtype: "int8" }),
      ]);
      return { featureExtractor, model };
    })();
  }

  const { featureExtractor, model } = await wespeakerPromise;
  onProgress?.({
    phase: "verifying",
    modelId: "wespeaker-voxceleb-resnet34-LM",
    percent: 70,
    detail: "Extracting 256-dim speaker embeddings from reference & cloned WAV...",
  });

  const [inRef, inGen] = await Promise.all([
    featureExtractor(ref16k),
    featureExtractor(gen16k),
  ]);
  const outRef = await model(inRef as Record<string, unknown>);
  const outGen = await model(inGen as Record<string, unknown>);

  const tensorRef = (outRef.embeddings || outRef.last_hidden_state) as { data: Float32Array };
  const tensorGen = (outGen.embeddings || outGen.last_hidden_state) as { data: Float32Array };
  const embRef = Array.from(tensorRef.data);
  const embGen = Array.from(tensorGen.data);
  const rawCosine = Number(cos_sim(embRef, embGen));
  const similarityPct = Number(Math.max(0, Math.min(100, rawCosine * 100)).toFixed(1));

  const bandLabel: SpeakerVerificationResult["bandLabel"] =
    rawCosine >= 0.6
      ? "Strong Match"
      : rawCosine >= 0.42
        ? "Borderline / Same-Speaker Variance"
        : "Low Match / Distinct Speaker";

  onProgress?.({
    phase: "complete",
    modelId: "wespeaker-voxceleb-resnet34-LM",
    percent: 100,
    detail: `WeSpeaker raw cosine: ${rawCosine.toFixed(4)} (${bandLabel})`,
  });

  return {
    rawCosine: Number(rawCosine.toFixed(4)),
    similarityPct,
    modelId: "onnx-community/wespeaker-voxceleb-resnet34-LM (int8)",
    bandLabel,
    sameSpeakerTypicalRange: "0.60 – 0.86",
    differentSpeakerTypicalRange: "< 0.42",
    honestCalibrationNote:
      "WeSpeaker 256-dim cosine similarity on this pair only (NOT a calibrated 99% guarantee). Typical same-speaker cross-sentence recordings score ~0.60–0.86; distinct speakers typically score <0.42.",
  };
}

let whisperPipelinePromise: Promise<
  (audio: Float32Array, options?: Record<string, unknown>) => Promise<{ text: string }>
> | null = null;

export async function transcribeAudioLocalBrowser(params: {
  wavBytes: Uint8Array;
  languageHint?: "hi" | "en" | "hinglish" | "auto";
  preferWebGpu?: boolean;
  ortWasmBaseUrl?: string;
  onProgress?: BrowserProgressCallback;
  signal?: AbortSignal;
}): Promise<LocalTranscriptionResult> {
  const started = performance.now();
  configureOrtEnv(params.ortWasmBaseUrl);
  throwIfAborted(params.signal);

  const decoded = decodeWavBytesToMonoFloat32(params.wavBytes);
  const pcm16k = resampleLinearPcm(decoded.samples, decoded.sampleRate, 16000);
  const clipped16k =
    pcm16k.length > 16000 * 30 ? selectActiveSpeechWindow(pcm16k, 16000, 30) : pcm16k;

  params.onProgress?.({
    phase: "initializing",
    modelId: "onnx-community/whisper-tiny",
    percent: 25,
    detail: "Loading local Whisper Tiny ONNX speech recognition model (~40 MB Q8)...",
  });

  if (!whisperPipelinePromise) {
    const canWebGpu =
      Boolean(params.preferWebGpu) && typeof (navigator as { gpu?: unknown })?.gpu !== "undefined";
    whisperPipelinePromise = (async () => {
      try {
        const asr = await pipeline("automatic-speech-recognition", "onnx-community/whisper-tiny", {
          dtype: "q8",
          device: canWebGpu ? "webgpu" : "wasm",
        });
        return asr as unknown as (
          audio: Float32Array,
          options?: Record<string, unknown>
        ) => Promise<{ text: string }>;
      } catch {
        const asrFallback = await pipeline(
          "automatic-speech-recognition",
          "onnx-community/whisper-tiny",
          { dtype: "q8", device: "wasm" }
        );
        return asrFallback as unknown as (
          audio: Float32Array,
          options?: Record<string, unknown>
        ) => Promise<{ text: string }>;
      }
    })();
  }

  const transcriber = await whisperPipelinePromise;
  throwIfAborted(params.signal);

  params.onProgress?.({
    phase: "synthesizing",
    modelId: "onnx-community/whisper-tiny",
    percent: 72,
    detail: "Transcribing reference speech locally in browser...",
  });

  const asrOpts: Record<string, unknown> = { task: "transcribe" };
  if (params.languageHint === "hi") {
    asrOpts.language = "hindi";
  } else if (params.languageHint === "en") {
    asrOpts.language = "english";
  }

  const output = await transcriber(clipped16k, asrOpts);
  const text = String(output?.text || "").trim();
  if (!text) {
    throw new Error("Local Whisper could not detect clear spoken words in this clip.");
  }

  const elapsedMs = Math.round(performance.now() - started);
  params.onProgress?.({
    phase: "complete",
    modelId: "onnx-community/whisper-tiny",
    percent: 100,
    detail: `Transcribed locally in ${(elapsedMs / 1000).toFixed(1)}s`,
  });

  return {
    text,
    languageUsed: params.languageHint || "auto",
    modelId: "onnx-community/whisper-tiny (q8)",
    elapsedMs,
  };
}
