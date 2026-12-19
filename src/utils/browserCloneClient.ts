import {
  encodeFloat32PcmToWavBytes,
  precacheBrowserModel,
  resampleLinearPcm,
  synthesizeWithBrowserEngine,
  transcribeAudioLocalBrowser,
  verifySpeakerIdentityWeSpeaker,
  type BrowserProgressEvent,
  type LocalTranscriptionResult,
  type SpeakerVerificationResult,
} from "./browserCloneEngine";
import { decodeAudioDataUrl } from "./audioMixer";
import {
  clearBrowserModelCache,
  getAllBrowserCacheStatuses,
  probeBrowserHardware,
  type BrowserCloneModelId,
  type BrowserHardwareCapabilities,
  type BrowserModelCacheStatus,
} from "./browserCloneModels";

export type { LocalTranscriptionResult, SpeakerVerificationResult };

export interface BrowserClientSynthesisOutput {
  wavDataUrl: string;
  wavBytes: Uint8Array;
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

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  onProgress?: (ev: BrowserProgressEvent) => void;
}

let workerInstance: Worker | null = null;
const pendingJobs = new Map<string, PendingJob>();

export function getOrtWasmBaseUrl(): string {
  if (typeof window === "undefined") return "";
  return new URL("./ort-wasm/", window.location.href).href;
}

function uint8ToWavDataUrl(bytes: Uint8Array): string {
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:audio/wav;base64,${btoa(bin)}`;
}

export function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  const b64 = (comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl).replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function getOrCreateWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (workerInstance) return workerInstance;

  try {
    const w = new Worker(new URL("../workers/browserCloneWorker.ts", import.meta.url), {
      type: "module",
    });
    w.onmessage = (
      ev: MessageEvent<{
        id: string;
        type: "progress" | "result" | "error";
        event?: BrowserProgressEvent;
        result?: unknown;
        error?: string;
        aborted?: boolean;
      }>
    ) => {
      const msg = ev.data;
      const job = pendingJobs.get(msg.id);
      if (!job) return;
      if (msg.type === "progress" && msg.event) {
        job.onProgress?.(msg.event);
        return;
      }
      pendingJobs.delete(msg.id);
      if (msg.type === "error") {
        if (msg.aborted) {
          job.reject(new DOMException(msg.error || "Cancelled.", "AbortError"));
        } else {
          job.reject(new Error(msg.error || "Browser inference failed."));
        }
        return;
      }
      job.resolve(msg.result);
    };
    w.onerror = (err) => {
      for (const [, job] of pendingJobs.entries()) {
        job.reject(new Error(err.message || "Browser inference worker crashed."));
      }
      pendingJobs.clear();
      workerInstance?.terminate();
      workerInstance = null;
    };
    workerInstance = w;
    return w;
  } catch {
    return null;
  }
}

function runWorkerRequest<T>(
  type: string,
  payload: unknown,
  opts?: {
    transfer?: Transferable[];
    onProgress?: (ev: BrowserProgressEvent) => void;
    signal?: AbortSignal;
  }
): Promise<T> {
  const w = getOrCreateWorker();
  if (!w) {
    return Promise.reject(new Error("Web Worker unavailable."));
  }

  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return new Promise<T>((resolve, reject) => {
    const abortHandler = () => {
      try {
        w.postMessage({ id, type: "cancel" });
      } catch {
        // ignore
      }
      pendingJobs.delete(id);
      reject(new DOMException("Operation cancelled by user.", "AbortError"));
    };

    if (opts?.signal?.aborted) {
      reject(new DOMException("Operation cancelled by user.", "AbortError"));
      return;
    }

    if (opts?.signal) {
      opts.signal.addEventListener("abort", abortHandler, { once: true });
    }

    pendingJobs.set(id, {
      resolve: (v) => {
        opts?.signal?.removeEventListener("abort", abortHandler);
        resolve(v as T);
      },
      reject: (e) => {
        opts?.signal?.removeEventListener("abort", abortHandler);
        reject(e);
      },
      onProgress: opts?.onProgress,
    });

    w.postMessage({ id, type, payload }, opts?.transfer || []);
  });
}

export function resetBrowserCloneWorker(): void {
  if (workerInstance) {
    for (const [, job] of pendingJobs.entries()) {
      job.reject(new DOMException("Worker reset.", "AbortError"));
    }
    pendingJobs.clear();
    workerInstance.terminate();
    workerInstance = null;
  }
}

export async function probeBrowserHardwareClient(): Promise<BrowserHardwareCapabilities> {
  // Prefer main-thread probe first because WebGPU/storage APIs are most reliably exposed there
  return probeBrowserHardware();
}

export async function getBrowserCacheStatusesClient(): Promise<BrowserModelCacheStatus[]> {
  return getAllBrowserCacheStatuses();
}

export async function clearBrowserModelCacheClient(
  modelId?: BrowserCloneModelId
): Promise<BrowserModelCacheStatus[]> {
  await clearBrowserModelCache(modelId);
  return getAllBrowserCacheStatuses();
}

export async function precacheBrowserModelClient(
  modelId: BrowserCloneModelId,
  onProgress?: (ev: BrowserProgressEvent) => void,
  signal?: AbortSignal
): Promise<BrowserModelCacheStatus[]> {
  try {
    return await runWorkerRequest<BrowserModelCacheStatus[]>(
      "precache",
      { modelId },
      { onProgress, signal }
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    await precacheBrowserModel(modelId, onProgress, signal);
    return getAllBrowserCacheStatuses();
  }
}

export async function synthesizeBrowserCloneClient(params: {
  modelId: BrowserCloneModelId;
  text: string;
  language: "hi" | "en" | "hinglish" | "auto";
  referenceWavDataUrl: string;
  exaggeration?: number;
  temperature?: number;
  repetitionPenalty?: number;
  lsdSteps?: number;
  preferWebGpu?: boolean;
  onProgress?: (ev: BrowserProgressEvent) => void;
  signal?: AbortSignal;
}): Promise<BrowserClientSynthesisOutput> {
  const refBytes = dataUrlToUint8Array(params.referenceWavDataUrl);
  const ortWasmBaseUrl = getOrtWasmBaseUrl();

  try {
    const transferBuf = refBytes.slice().buffer;
    const raw = await runWorkerRequest<{
      wavBuffer: ArrayBuffer;
      sampleRate: 24000;
      durationSec: number;
      elapsedMs: number;
      executionProvider: "webgpu" | "wasm";
      modelId: BrowserCloneModelId;
      modelLabel: string;
      languageUsed: string;
      warnings: string[];
      unkTokenCount?: number;
    }>(
      "synthesize",
      {
        modelId: params.modelId,
        text: params.text,
        language: params.language,
        referenceWavBuffer: transferBuf,
        exaggeration: params.exaggeration,
        temperature: params.temperature,
        repetitionPenalty: params.repetitionPenalty,
        lsdSteps: params.lsdSteps,
        preferWebGpu: params.preferWebGpu,
        ortWasmBaseUrl,
      },
      {
        transfer: [transferBuf],
        onProgress: params.onProgress,
        signal: params.signal,
      }
    );

    const outBytes = new Uint8Array(raw.wavBuffer);
    return {
      wavDataUrl: uint8ToWavDataUrl(outBytes),
      wavBytes: outBytes,
      sampleRate: raw.sampleRate,
      durationSec: raw.durationSec,
      elapsedMs: raw.elapsedMs,
      executionProvider: raw.executionProvider,
      modelId: raw.modelId,
      modelLabel: raw.modelLabel,
      languageUsed: raw.languageUsed,
      warnings: raw.warnings,
      unkTokenCount: raw.unkTokenCount,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    const msg = err instanceof Error ? err.message : "";
    // Only fall back to main thread if Worker startup itself failed (CSP/sandbox), NOT for model/OOM errors
    if (!msg.includes("Worker")) {
      throw err;
    }
    const direct = await synthesizeWithBrowserEngine({
      modelId: params.modelId,
      text: params.text,
      language: params.language,
      referenceWavBytes: refBytes,
      exaggeration: params.exaggeration,
      temperature: params.temperature,
      repetitionPenalty: params.repetitionPenalty,
      lsdSteps: params.lsdSteps,
      preferWebGpu: params.preferWebGpu,
      ortWasmBaseUrl,
      onProgress: params.onProgress,
      signal: params.signal,
    });
    return {
      wavDataUrl: uint8ToWavDataUrl(direct.wavBytes),
      wavBytes: direct.wavBytes,
      sampleRate: direct.sampleRate,
      durationSec: direct.durationSec,
      elapsedMs: direct.elapsedMs,
      executionProvider: direct.executionProvider,
      modelId: direct.modelId,
      modelLabel: direct.modelLabel,
      languageUsed: direct.languageUsed,
      warnings: direct.warnings,
      unkTokenCount: direct.unkTokenCount,
    };
  }
}

export async function verifySpeakerIdentityClient(
  referenceWavDataUrl: string,
  generatedWavDataUrl: string,
  onProgress?: (ev: BrowserProgressEvent) => void
): Promise<SpeakerVerificationResult> {
  const refBytes = dataUrlToUint8Array(referenceWavDataUrl);
  const genBytes = dataUrlToUint8Array(generatedWavDataUrl);
  const ortWasmBaseUrl = getOrtWasmBaseUrl();

  try {
    const b1 = refBytes.slice().buffer;
    const b2 = genBytes.slice().buffer;
    return await runWorkerRequest<SpeakerVerificationResult>(
      "verify-speaker",
      {
        referenceWavBuffer: b1,
        generatedWavBuffer: b2,
        ortWasmBaseUrl,
      },
      {
        transfer: [b1, b2],
        onProgress,
      }
    );
  } catch {
    return verifySpeakerIdentityWeSpeaker(refBytes, genBytes, ortWasmBaseUrl, onProgress);
  }
}

export async function transcribeAudioLocalClient(
  audioDataUrl: string,
  opts?: {
    languageHint?: "hi" | "en" | "hinglish" | "auto";
    preferWebGpu?: boolean;
    onProgress?: (ev: BrowserProgressEvent) => void;
    signal?: AbortSignal;
  }
): Promise<LocalTranscriptionResult> {
  const decoded = await decodeAudioDataUrl(audioDataUrl);
  const left = decoded.getChannelData(0);
  const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;
  const mono = new Float32Array(left.length);
  for (let i = 0; i < left.length; i++) {
    mono[i] = right ? (left[i] + right[i]) * 0.5 : left[i];
  }
  const pcm16k = resampleLinearPcm(mono, decoded.sampleRate || 24000, 16000);
  const wav16kBytes = encodeFloat32PcmToWavBytes(pcm16k, 16000);
  const ortWasmBaseUrl = getOrtWasmBaseUrl();

  try {
    const buf = wav16kBytes.slice().buffer;
    return await runWorkerRequest<LocalTranscriptionResult>(
      "transcribe",
      {
        wavBuffer: buf,
        languageHint: opts?.languageHint,
        preferWebGpu: opts?.preferWebGpu,
        ortWasmBaseUrl,
      },
      {
        transfer: [buf],
        onProgress: opts?.onProgress,
        signal: opts?.signal,
      }
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    return transcribeAudioLocalBrowser({
      wavBytes: wav16kBytes,
      languageHint: opts?.languageHint,
      preferWebGpu: opts?.preferWebGpu,
      ortWasmBaseUrl,
      onProgress: opts?.onProgress,
      signal: opts?.signal,
    });
  }
}
