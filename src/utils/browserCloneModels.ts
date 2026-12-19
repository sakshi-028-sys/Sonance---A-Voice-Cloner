import type { LocalCloneModelId } from "../types/studio";

export const BROWSER_CLONE_CACHE_NAME = "sonance-browser-clone-v1";

export interface BrowserModelArtifact {
  url: string;
  fileName: string;
  approxBytes: number;
  required: boolean;
}

export interface BrowserCloneModelSpec {
  id: Extract<
    LocalCloneModelId,
    "browser-chatterbox-multilingual" | "browser-pocket-hindi" | "browser-pocket-english"
  >;
  name: string;
  shortLabel: string;
  upstreamRepo: string;
  license: string;
  licenseSummary: string;
  commercialSafe: boolean;
  commercialNote: string;
  languages: string[];
  languageSummary: string;
  hindiSupport: string;
  hinglishSupport: string;
  englishSupport: string;
  totalApproxBytes: number;
  totalSizeLabel: string;
  recommendedRuntime: "webgpu" | "wasm";
  minRecommendedRamGb: number;
  sampleRate: 24000;
  artifacts: BrowserModelArtifact[];
}

export const BROWSER_CLONE_MODELS: Record<
  BrowserCloneModelSpec["id"],
  BrowserCloneModelSpec
> = {
  "browser-chatterbox-multilingual": {
    id: "browser-chatterbox-multilingual",
    name: "Chatterbox Multilingual ONNX (Q4)",
    shortLabel: "Chatterbox Multilingual (WebGPU · 1.56 GB)",
    upstreamRepo: "onnx-community/chatterbox-multilingual-ONNX",
    license: "MIT License",
    licenseSummary: "MIT (Code & Weights · Resemble AI + onnx-community)",
    commercialSafe: true,
    commercialNote: "Commercial use permitted under MIT License (retain MIT notice).",
    languages: [
      "hi",
      "en",
      "ar",
      "da",
      "de",
      "el",
      "es",
      "fi",
      "fr",
      "he",
      "it",
      "ja",
      "ko",
      "ms",
      "nl",
      "no",
      "pl",
      "pt",
      "ru",
      "sv",
      "sw",
      "tr",
      "zh",
    ],
    languageSummary: "Hindi, Hinglish, English + 20 languages (2,454-token vocab)",
    hindiSupport: "Native Devanagari [hi] token conditioning (0 [UNK] tokens)",
    hinglishSupport: "Mixed Devanagari + Latin code-switching inside one prompt",
    englishSupport: "Native [en] multilingual speaker-conditioned synthesis",
    totalApproxBytes: 1555 * 1024 * 1024,
    totalSizeLabel: "~1.56 GB",
    recommendedRuntime: "webgpu",
    minRecommendedRamGb: 6,
    sampleRate: 24000,
    artifacts: [
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/tokenizer.json",
        fileName: "tokenizer.json",
        approxBytes: 70 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/tokenizer_config.json",
        fileName: "tokenizer_config.json",
        approxBytes: 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/embed_tokens.onnx",
        fileName: "embed_tokens.onnx",
        approxBytes: 14 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/embed_tokens.onnx_data",
        fileName: "embed_tokens.onnx_data",
        approxBytes: 68 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/speech_encoder.onnx",
        fileName: "speech_encoder.onnx",
        approxBytes: 1.2 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/speech_encoder.onnx_data",
        fileName: "speech_encoder.onnx_data",
        approxBytes: 591 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/language_model_q4.onnx",
        fileName: "language_model_q4.onnx",
        approxBytes: 230 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/language_model_q4.onnx_data",
        fileName: "language_model_q4.onnx_data",
        approxBytes: 354 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/conditional_decoder.onnx",
        fileName: "conditional_decoder.onnx",
        approxBytes: 6.4 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/onnx-community/chatterbox-multilingual-ONNX/resolve/main/onnx/conditional_decoder.onnx_data",
        fileName: "conditional_decoder.onnx_data",
        approxBytes: 534 * 1024 * 1024,
        required: true,
      },
    ],
  },

  "browser-pocket-hindi": {
    id: "browser-pocket-hindi",
    name: "Pocket TTS Hindi ONNX (INT4)",
    shortLabel: "Pocket TTS Hindi (CPU/WASM · 107 MB)",
    upstreamRepo: "prasadvittaldev/pocket-tts-hindi-onnx-int4",
    license: "CC-BY-4.0 / Upstream Notice",
    licenseSummary: "Kyutai Pocket TTS + IndicVoices (CC-BY-4.0 attribution) · MIT ONNX Exporter",
    commercialSafe: true,
    commercialNote:
      "Commercial use permitted with CC-BY-4.0 attribution to Kyutai, AI4Bharat IndicVoices, and saryps-labs.",
    languages: ["hi"],
    languageSummary: "Hindi Devanagari (3,986 Devanagari SentencePiece tokens)",
    hindiSupport: "High-speed native Devanagari Hindi cloning via Mimi encoder",
    hinglishSupport:
      "Devanagari-primary vocab — convert Roman Hindi tokens to Devanagari first for best results",
    englishSupport: "Not trained for English (use Chatterbox Multilingual or Pocket TTS English)",
    totalApproxBytes: 107 * 1024 * 1024,
    totalSizeLabel: "~107 MB",
    recommendedRuntime: "wasm",
    minRecommendedRamGb: 2,
    sampleRate: 24000,
    artifacts: [
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/bundle.json",
        fileName: "bundle.json",
        approxBytes: 25 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/tokenizer.model",
        fileName: "tokenizer.model",
        approxBytes: 330 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/bos_before_voice.npy",
        fileName: "bos_before_voice.npy",
        approxBytes: 4.5 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/mimi_encoder_int8.onnx",
        fileName: "mimi_encoder_int8.onnx",
        approxBytes: 20.8 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/text_conditioner.onnx",
        fileName: "text_conditioner.onnx",
        approxBytes: 16.4 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/flow_lm_main_int4.onnx",
        fileName: "flow_lm_main_int4.onnx",
        approxBytes: 40.8 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/flow_lm_flow_int8.onnx",
        fileName: "flow_lm_flow_int8.onnx",
        approxBytes: 10.0 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/prasadvittaldev/pocket-tts-hindi-onnx-int4/resolve/main/mimi_decoder_int8.onnx",
        fileName: "mimi_decoder_int8.onnx",
        approxBytes: 22.7 * 1024 * 1024,
        required: true,
      },
    ],
  },

  "browser-pocket-english": {
    id: "browser-pocket-english",
    name: "Pocket TTS English ONNX (INT8)",
    shortLabel: "Pocket TTS English (CPU/WASM · 140 MB)",
    upstreamRepo: "KevinAHM/pocket-tts-onnx",
    license: "CC-BY-4.0 / MIT Exporter",
    licenseSummary: "Kyutai Pocket TTS Weights (CC-BY-4.0) · MIT ONNX Exporter",
    commercialSafe: true,
    commercialNote:
      "Commercial use permitted under CC-BY-4.0 attribution to Kyutai & MIT ONNX export.",
    languages: ["en"],
    languageSummary: "English + Cross-lingual Voice Cloning via Mimi Encoder",
    hindiSupport: "Not trained for Hindi (use Pocket TTS Hindi or Chatterbox Multilingual)",
    hinglishSupport: "English words only; route Hindi blocks to Pocket TTS Hindi or Chatterbox",
    englishSupport: "Fast CPU/WASM English synthesis preserving reference speaker identity",
    totalApproxBytes: 140 * 1024 * 1024,
    totalSizeLabel: "~140 MB",
    recommendedRuntime: "wasm",
    minRecommendedRamGb: 2,
    sampleRate: 24000,
    artifacts: [
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/bundle.json",
        fileName: "bundle.json",
        approxBytes: 25 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/tokenizer.model",
        fileName: "tokenizer.model",
        approxBytes: 60 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/bos_before_voice.npy",
        fileName: "bos_before_voice.npy",
        approxBytes: 4.5 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/mimi_encoder_int8.onnx",
        fileName: "mimi_encoder_int8.onnx",
        approxBytes: 20.8 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/text_conditioner.onnx",
        fileName: "text_conditioner.onnx",
        approxBytes: 16.4 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/flow_lm_main_int8.onnx",
        fileName: "flow_lm_main_int8.onnx",
        approxBytes: 76.3 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/flow_lm_flow_int8.onnx",
        fileName: "flow_lm_flow_int8.onnx",
        approxBytes: 10.0 * 1024 * 1024,
        required: true,
      },
      {
        url: "https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/main/onnx/english_2026-04/mimi_decoder_int8.onnx",
        fileName: "mimi_decoder_int8.onnx",
        approxBytes: 22.7 * 1024 * 1024,
        required: true,
      },
    ],
  },
};

export type BrowserCloneModelId = BrowserCloneModelSpec["id"];

export function isBrowserNativeModelId(id: string): id is BrowserCloneModelId {
  return (
    id === "browser-chatterbox-multilingual" ||
    id === "browser-pocket-hindi" ||
    id === "browser-pocket-english"
  );
}

export interface BrowserHardwareCapabilities {
  webGpuSupported: boolean;
  webGpuAdapterName: string | null;
  shaderF16Supported: boolean;
  wasmSupported: boolean;
  deviceMemoryGb: number | null;
  hardwareConcurrency: number;
  online: boolean;
  cacheApiSupported: boolean;
  storageQuotaMb: number | null;
  storageUsageMb: number | null;
  recommendedModel: BrowserCloneModelId;
  recommendationReason: string;
}

export interface BrowserModelCacheStatus {
  modelId: BrowserCloneModelId;
  cachedFiles: number;
  totalFiles: number;
  cachedBytes: number;
  readyOffline: boolean;
}

export async function probeBrowserHardware(): Promise<BrowserHardwareCapabilities> {
  const nav = (typeof navigator !== "undefined" ? navigator : {}) as {
    gpu?: {
      requestAdapter?: () => Promise<{
        name?: string;
        info?: { description?: string; vendor?: string; architecture?: string };
        features?: { has?: (name: string) => boolean };
      } | null>;
    };
    deviceMemory?: number;
    hardwareConcurrency?: number;
    onLine?: boolean;
    storage?: { estimate?: () => Promise<{ quota?: number; usage?: number }> };
  };

  let webGpuSupported = false;
  let webGpuAdapterName: string | null = null;
  let shaderF16Supported = false;

  if (nav.gpu && typeof nav.gpu.requestAdapter === "function") {
    try {
      const adapter = await nav.gpu.requestAdapter();
      if (adapter) {
        webGpuSupported = true;
        shaderF16Supported = Boolean(adapter.features?.has?.("shader-f16"));
        const desc =
          adapter.info?.description ||
          adapter.info?.architecture ||
          adapter.info?.vendor ||
          adapter.name ||
          "WebGPU Adapter";
        webGpuAdapterName = desc;
      }
    } catch {
      webGpuSupported = false;
    }
  }

  let storageQuotaMb: number | null = null;
  let storageUsageMb: number | null = null;
  if (nav.storage?.estimate) {
    try {
      const est = await nav.storage.estimate();
      if (typeof est.quota === "number") storageQuotaMb = Math.round(est.quota / (1024 * 1024));
      if (typeof est.usage === "number") storageUsageMb = Math.round(est.usage / (1024 * 1024));
    } catch {
      // ignore
    }
  }

  const deviceMemoryGb = typeof nav.deviceMemory === "number" ? nav.deviceMemory : null;
  const hardwareConcurrency =
    typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : 4;
  const cacheApiSupported = typeof caches !== "undefined";
  const wasmSupported = typeof WebAssembly === "object";
  const online = typeof nav.onLine === "boolean" ? nav.onLine : true;

  const enoughRamForChatterbox = deviceMemoryGb === null || deviceMemoryGb >= 6;
  const recommendedModel: BrowserCloneModelId =
    webGpuSupported && enoughRamForChatterbox
      ? "browser-chatterbox-multilingual"
      : "browser-pocket-hindi";

  const recommendationReason =
    recommendedModel === "browser-chatterbox-multilingual"
      ? `WebGPU detected (${webGpuAdapterName || "GPU"}) — Chatterbox Multilingual ONNX (~1.56 GB cached once) provides native Hindi, Hinglish & English cloning.`
      : !webGpuSupported
        ? "WebGPU is unavailable on this browser/GPU; Pocket TTS ONNX (~107 MB Hindi / ~140 MB English) runs cleanly in CPU WASM without high memory pressure."
        : `Reported device memory (${deviceMemoryGb} GB) is compact; Pocket TTS ONNX (~107 MB Hindi / ~140 MB English) avoids browser RAM pressure.`;

  return {
    webGpuSupported,
    webGpuAdapterName,
    shaderF16Supported,
    wasmSupported,
    deviceMemoryGb,
    hardwareConcurrency,
    online,
    cacheApiSupported,
    storageQuotaMb,
    storageUsageMb,
    recommendedModel,
    recommendationReason,
  };
}

export async function getAllBrowserCacheStatuses(): Promise<BrowserModelCacheStatus[]> {
  const results: BrowserModelCacheStatus[] = [];
  const cache =
    typeof caches !== "undefined" ? await caches.open(BROWSER_CLONE_CACHE_NAME) : null;

  for (const spec of Object.values(BROWSER_CLONE_MODELS)) {
    let cachedFiles = 0;
    let cachedBytes = 0;
    if (cache) {
      for (const art of spec.artifacts) {
        const hit = await cache.match(art.url);
        if (hit) {
          cachedFiles += 1;
          const lenHeader = hit.headers.get("content-length");
          cachedBytes += lenHeader ? Number(lenHeader) || art.approxBytes : art.approxBytes;
        }
      }
    }
    results.push({
      modelId: spec.id,
      cachedFiles,
      totalFiles: spec.artifacts.length,
      cachedBytes,
      readyOffline: cachedFiles === spec.artifacts.length,
    });
  }
  return results;
}

export async function clearBrowserModelCache(modelId?: BrowserCloneModelId): Promise<void> {
  if (typeof caches === "undefined") return;
  if (!modelId) {
    await caches.delete(BROWSER_CLONE_CACHE_NAME);
    return;
  }
  const cache = await caches.open(BROWSER_CLONE_CACHE_NAME);
  const spec = BROWSER_CLONE_MODELS[modelId];
  for (const art of spec.artifacts) {
    await cache.delete(art.url);
  }
}

export async function fetchCachedModelBytes(
  url: string,
  fileName: string,
  approxBytes: number,
  onProgress?: (loadedBytes: number, totalBytes: number, fromCache: boolean) => void,
  signal?: AbortSignal
): Promise<Uint8Array> {
  if (signal?.aborted) {
    throw new DOMException("Download cancelled.", "AbortError");
  }

  let cache: Cache | null = null;
  if (typeof caches !== "undefined") {
    try {
      cache = await caches.open(BROWSER_CLONE_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) {
        const buf = await cached.arrayBuffer();
        if (buf.byteLength > 0) {
          onProgress?.(buf.byteLength, buf.byteLength, true);
          return new Uint8Array(buf);
        }
      }
    } catch {
      cache = null;
    }
  }

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error(
      `Browser is offline and '${fileName}' is not cached yet. Connect once to cache this model for offline use.`
    );
  }

  const res = await fetch(url, { signal, mode: "cors" });
  if (!res.ok) {
    throw new Error(`Failed to fetch model file ${fileName} (HTTP ${res.status}).`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) || approxBytes : approxBytes;

  let bytes: Uint8Array;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException("Download cancelled.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        onProgress?.(loaded, Math.max(totalBytes, loaded), false);
      }
    }
    bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    const buf = await res.arrayBuffer();
    bytes = new Uint8Array(buf);
    onProgress?.(bytes.byteLength, bytes.byteLength, false);
  }

  if (cache && bytes.byteLength > 0) {
    try {
      const storeHeaders = new Headers({
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
      });
      await cache.put(url, new Response(bytes.slice().buffer, { status: 200, headers: storeHeaders }));
    } catch {
      // Cache quota exceeded — continue cleanly in memory
    }
  }

  return bytes;
}
