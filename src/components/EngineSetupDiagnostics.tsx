import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  WifiOff,
} from "lucide-react";
import type {
  CloneExecutionRuntime,
  GenerationDiagnostics,
  LocalCloneModelId,
  LocalEngineConfig,
} from "../types/studio";
import { convertAudioDataUrlToMp3, encodeWavFromAudioBuffer } from "../utils/audioMixer";
import { safeFetchJson } from "../utils/apiClient";
import type { BrowserProgressEvent } from "../utils/browserCloneEngine";
import {
  clearBrowserModelCacheClient,
  getBrowserCacheStatusesClient,
  precacheBrowserModelClient,
  probeBrowserHardwareClient,
} from "../utils/browserCloneClient";
import {
  BROWSER_CLONE_MODELS,
  isBrowserNativeModelId,
  type BrowserCloneModelId,
  type BrowserHardwareCapabilities,
  type BrowserModelCacheStatus,
} from "../utils/browserCloneModels";
import { WaveformPlayer } from "./WaveformPlayer";

interface EngineSetupDiagnosticsProps {
  config: LocalEngineConfig;
  diagnosticsHistory: GenerationDiagnostics[];
  onUpdateConfig: (next: LocalEngineConfig) => void;
  onRecordDiagnostic: (entry: GenerationDiagnostics) => void;
  onClearDiagnostics: () => void;
}

interface HealthModelInfo {
  id: string;
  label: string;
  license: string;
  archived?: boolean;
  requires_reference_transcript?: boolean;
  hf_token_configured?: boolean;
  available: boolean;
  missing_reason?: string | null;
}

interface BackendHealthState {
  status: string;
  device: string;
  gpu_name?: string | null;
  vram_total_gb?: number | null;
  cpu_cores: number;
  ffmpeg_available: boolean;
  max_workers: number;
  active_jobs: number;
  auth_required?: boolean;
  models: HealthModelInfo[];
}

function isLoopbackTarget(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    return false;
  }
}

function extractBackendError(parsed: Record<string, unknown>, fallback: string): string {
  const detail = parsed.detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (detail && typeof detail === "object") {
    const obj = detail as Record<string, unknown>;
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.request_id ? `${obj.error} (Request ID: ${String(obj.request_id)})` : obj.error;
    }
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
  }
  if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
  return fallback;
}

function normalizeBackendHealth(raw: Record<string, unknown>): BackendHealthState {
  const hw = (raw.hardware && typeof raw.hardware === "object" ? raw.hardware : {}) as Record<string, unknown>;
  const conc = (raw.concurrency && typeof raw.concurrency === "object" ? raw.concurrency : {}) as Record<string, unknown>;
  const rawModels = Array.isArray(raw.models) ? raw.models : [];

  const models: HealthModelInfo[] = rawModels.map((item) => {
    const m = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const id = String(m.id || "unknown");
    const installed = typeof m.available === "boolean" ? m.available : Boolean(m.package_installed);
    const maint = String(m.maintenance_status || "");
    const archived = typeof m.archived === "boolean" ? m.archived : maint.toLowerCase().includes("archived");
    return {
      id,
      label: String(m.label || m.name || id),
      license: String(m.license || "Open-Source"),
      archived,
      requires_reference_transcript: Boolean(m.requires_reference_transcript ?? m.requires_ref_transcript),
      hf_token_configured: typeof m.hf_token_configured === "boolean" ? m.hf_token_configured : undefined,
      available: installed,
      missing_reason:
        typeof m.missing_reason === "string" && m.missing_reason
          ? m.missing_reason
          : !installed && typeof m.install_hint === "string"
            ? m.install_hint
            : null,
    };
  });

  return {
    status: String(raw.status || (raw.ok ? "ok" : "unknown")),
    device: String(raw.device || hw.device || "cpu"),
    gpu_name: (raw.gpu_name ?? hw.gpu_name ?? null) as string | null,
    vram_total_gb: (raw.vram_total_gb ?? hw.vram_gb ?? null) as number | null,
    cpu_cores: Number(raw.cpu_cores ?? hw.cpu_count ?? 2),
    ffmpeg_available: Boolean(raw.ffmpeg_available),
    max_workers: Number(raw.max_workers ?? conc.max_workers ?? 2),
    active_jobs: Number(raw.active_jobs ?? conc.active_jobs ?? 0),
    auth_required: Boolean(raw.auth_required),
    models,
  };
}

export function EngineSetupDiagnostics({
  config,
  diagnosticsHistory,
  onUpdateConfig,
  onRecordDiagnostic,
  onClearDiagnostics,
}: EngineSetupDiagnosticsProps) {
  const [hw, setHw] = useState<BrowserHardwareCapabilities | null>(null);
  const [cacheStatuses, setCacheStatuses] = useState<BrowserModelCacheStatus[]>([]);
  const [precacheProgress, setPrecacheProgress] = useState<BrowserProgressEvent | null>(null);
  const [precacheAbort, setPrecacheAbort] = useState<AbortController | null>(null);
  const [browserErr, setBrowserErr] = useState("");
  const [showExpertPython, setShowExpertPython] = useState(
    config.executionRuntime === "expert-python-server"
  );

  const [isTestingConn, setIsTestingConn] = useState(false);
  const [connError, setConnError] = useState("");
  const [health, setHealth] = useState<BackendHealthState | null>(null);
  const [isTestingAudio, setIsTestingAudio] = useState(false);
  const [testAudioUrl, setTestAudioUrl] = useState("");
  const [testSummary, setTestSummary] = useState("");

  const executionRuntime: CloneExecutionRuntime =
    config.executionRuntime || "browser-native";

  const refreshBrowserTelemetry = async () => {
    try {
      const [probe, cachesList] = await Promise.all([
        probeBrowserHardwareClient(),
        getBrowserCacheStatusesClient(),
      ]);
      setHw(probe);
      setCacheStatuses(cachesList);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void refreshBrowserTelemetry();
  }, []);

  const handleRuntimeSwitch = (nextRuntime: CloneExecutionRuntime) => {
    let nextModel: LocalCloneModelId = config.preferredModel;
    if (nextRuntime === "browser-native" && !isBrowserNativeModelId(nextModel)) {
      nextModel = hw?.recommendedModel || "browser-chatterbox-multilingual";
    } else if (nextRuntime === "expert-python-server" && isBrowserNativeModelId(nextModel)) {
      nextModel = "chatterbox-multilingual";
    }
    onUpdateConfig({
      ...config,
      executionRuntime: nextRuntime,
      preferredModel: nextModel,
    });
    if (nextRuntime === "expert-python-server") {
      setShowExpertPython(true);
    }
  };

  const handlePrecacheModel = async (modelId: BrowserCloneModelId) => {
    setBrowserErr("");
    const ctrl = new AbortController();
    setPrecacheAbort(ctrl);
    try {
      const updated = await precacheBrowserModelClient(
        modelId,
        (ev) => setPrecacheProgress(ev),
        ctrl.signal
      );
      setCacheStatuses(updated);
      await refreshBrowserTelemetry();
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setBrowserErr(err instanceof Error ? err.message : "Failed to download model weights.");
      }
    } finally {
      setPrecacheAbort(null);
      setPrecacheProgress(null);
    }
  };

  const handleClearCache = async (modelId?: BrowserCloneModelId) => {
    setBrowserErr("");
    const updated = await clearBrowserModelCacheClient(modelId);
    setCacheStatuses(updated);
    await refreshBrowserTelemetry();
  };

  const handleTestConnection = async () => {
    setIsTestingConn(true);
    setConnError("");
    const base = config.backendUrl.trim().replace(/\/+$/, "");
    if (!base) {
      setConnError("Enter your optional Python voice cloning server URL (e.g. http://127.0.0.1:8000).");
      setIsTestingConn(false);
      return;
    }

    try {
      let rawData: Record<string, unknown>;
      if (isLoopbackTarget(base)) {
        const headers: Record<string, string> = {};
        if (config.authToken?.trim()) {
          headers.Authorization = `Bearer ${config.authToken.trim()}`;
        }
        const res = await fetch(`${base}/health`, { method: "GET", headers });
        const text = await res.text();
        const parsed = JSON.parse(text || "{}") as Record<string, unknown>;
        if (!res.ok) {
          throw new Error(extractBackendError(parsed, `HTTP ${res.status}`));
        }
        rawData = parsed;
      } else {
        rawData = await safeFetchJson<Record<string, unknown>>("/api/local-clone/health", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            backendUrl: base,
            authToken: config.authToken?.trim() || undefined,
          }),
        });
      }
      setHealth(normalizeBackendHealth(rawData));
    } catch (err) {
      setHealth(null);
      setConnError(
        err instanceof Error
          ? err.message
          : `Could not connect to Python backend at ${base}.`
      );
    } finally {
      setIsTestingConn(false);
    }
  };

  const handleGenerateTestAudio = async () => {
    setIsTestingAudio(true);
    setTestSummary("");
    setConnError("");
    const started = performance.now();
    try {
      const sampleRate = config.targetSampleRate || 24000;
      const durationSec = 2.0;
      const length = Math.floor(sampleRate * durationSec);
      const buf = new AudioBuffer({ length, numberOfChannels: 1, sampleRate });
      const ch = buf.getChannelData(0);
      for (let i = 0; i < length; i++) {
        const t = i / sampleRate;
        const env = Math.min(1, t * 12) * Math.min(1, (durationSec - t) * 12);
        const f0 = 155 + 22 * Math.sin(2 * Math.PI * 1.4 * t);
        ch[i] =
          0.26 *
          env *
          (0.6 * Math.sin(2 * Math.PI * f0 * t) +
            0.28 * Math.sin(2 * Math.PI * f0 * 2 * t) +
            0.12 * Math.sin(2 * Math.PI * f0 * 3 * t));
      }
      const wavBlob = encodeWavFromAudioBuffer(buf);
      const wavUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ""));
        r.onerror = () => reject(r.error);
        r.readAsDataURL(wavBlob);
      });

      const mp3Result = await convertAudioDataUrlToMp3(wavUrl);
      setTestAudioUrl(wavUrl);
      setTestSummary(
        `Browser WebAudio + WAV (${(wavBlob.size / 1024).toFixed(1)} KB) + 320 kbps MP3 (${(mp3Result.blob.size / 1024).toFixed(1)} KB) pipeline verified.`
      );
      onRecordDiagnostic({
        requestId: `diag-${Date.now().toString(36)}`,
        timestamp: Date.now(),
        engineId: "webaudio-pipeline-check",
        engineLabel: "Sonance Audio Pipeline Self-Test",
        engineCategory: "browser-preview",
        provider: "Local Browser DSP",
        modelVersion: "WAV + LAME 320k MP3",
        localVsCloud: "browser",
        supportsReferenceCloning: false,
        languagesSupported: "N/A (Pipeline Test)",
        knownRequestLimits: "Local DSP self-test (not neural voice inference)",
        status: "success",
        durationMs: Math.round(performance.now() - started),
        nativeSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        isUpsampled: false,
      });
    } catch (err) {
      setConnError(
        err instanceof Error ? err.message : "Audio pipeline verification failed."
      );
    } finally {
      setIsTestingAudio(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Primary Browser-Native Runtime & Hardware Diagnostics */}
      <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-zinc-100 pb-4">
          <div>
            <div className="text-xs font-mono uppercase tracking-wider text-orange-600">
              Primary Execution Mode — Zero Installation Required
            </div>
            <h2 className="text-lg font-semibold text-zinc-950">
              Browser-Native WebGPU / ONNX Engine & Offline Model Cache
            </h2>
            <p className="text-xs text-zinc-600 mt-0.5 max-w-3xl">
              Runs neural voice cloning inside the visitor&apos;s browser using ONNX Runtime WebGPU &amp; WASM. Automatically downloads weights once and caches them persistently for offline synthesis with no API credits, daily quotas, or backend setup.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void refreshBrowserTelemetry()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-900 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh Hardware Probe
            </button>
          </div>
        </div>

        {/* Runtime Selector */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => handleRuntimeSwitch("browser-native")}
            className={`text-left p-4 rounded-xl border transition-colors cursor-pointer ${
              executionRuntime === "browser-native"
                ? "border-orange-500 bg-orange-50/40"
                : "border-zinc-200 bg-white hover:bg-zinc-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-zinc-950">
                Browser-Native ONNX / WebGPU (Primary)
              </span>
              <span className="text-[11px] font-mono text-orange-700">
                {executionRuntime === "browser-native" ? "ACTIVE" : "SELECT"}
              </span>
            </div>
            <p className="text-xs text-zinc-600 mt-1">
              Public Netlify mode: zero Python, zero CUDA install, zero backend URL or API keys. Automatic browser cache + offline inference.
            </p>
          </button>

          <button
            type="button"
            onClick={() => handleRuntimeSwitch("expert-python-server")}
            className={`text-left p-4 rounded-xl border transition-colors cursor-pointer ${
              executionRuntime === "expert-python-server"
                ? "border-zinc-950 bg-zinc-50"
                : "border-zinc-200 bg-white hover:bg-zinc-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-zinc-950">
                Optional Expert Mode: Python Server
              </span>
              <span className="text-[11px] font-mono text-zinc-700">
                {executionRuntime === "expert-python-server" ? "ACTIVE" : "OPTIONAL"}
              </span>
            </div>
            <p className="text-xs text-zinc-600 mt-1">
              For advanced users who want PyTorch GPU inference via self-hosted python-backend/ (Chatterbox or AI4Bharat IndicF5).
            </p>
          </button>
        </div>

        {/* Detected Browser Hardware Cards */}
        {hw && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
            <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-lg">
              <div className="text-[11px] text-zinc-500 flex items-center gap-1">
                <Cpu className="w-3.5 h-3.5" /> WebGPU Acceleration
              </div>
              <div className="text-sm font-semibold text-zinc-950 mt-1">
                {hw.webGpuSupported ? "Available" : "CPU WASM Only"}
              </div>
              <div className="text-[11px] text-zinc-500 truncate">
                {hw.webGpuAdapterName || "No WebGPU adapter detected"}
              </div>
            </div>

            <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-lg">
              <div className="text-[11px] text-zinc-500 flex items-center gap-1">
                <Server className="w-3.5 h-3.5" /> CPU &amp; Device RAM
              </div>
              <div className="text-sm font-semibold text-zinc-950 mt-1">
                {hw.hardwareConcurrency} Threads · {hw.deviceMemoryGb ? `${hw.deviceMemoryGb} GB` : "RAM Auto"}
              </div>
              <div className="text-[11px] text-zinc-500 font-mono">
                SIMD WASM: {hw.wasmSupported ? "Ready" : "Unavailable"}
              </div>
            </div>

            <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-lg">
              <div className="text-[11px] text-zinc-500 flex items-center gap-1">
                <HardDrive className="w-3.5 h-3.5" /> Browser Cache Quota
              </div>
              <div className="text-sm font-semibold text-zinc-950 mt-1">
                {hw.storageQuotaMb ? `${(hw.storageQuotaMb / 1024).toFixed(1)} GB Quota` : "Cache API Ready"}
              </div>
              <div className="text-[11px] text-zinc-500 font-mono">
                {hw.storageUsageMb ?? 0} MB used
              </div>
            </div>

            <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-lg">
              <div className="text-[11px] text-zinc-500 flex items-center gap-1">
                {hw.online ? <ShieldCheck className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
                Network &amp; Offline
              </div>
              <div className="text-sm font-semibold text-zinc-950 mt-1">
                {hw.online ? "Online (Can Download)" : "Offline Mode"}
              </div>
              <div className="text-[11px] text-zinc-500">
                {typeof navigator !== "undefined" && "serviceWorker" in navigator
                  ? "PWA offline shell + weight cache"
                  : "Auto-cache persists weights"}
              </div>
            </div>
          </div>
        )}

        {hw && (
          <div className="text-xs bg-zinc-50 border border-zinc-200 rounded-lg p-3 text-zinc-700">
            <strong>Hardware Recommendation:</strong> {hw.recommendationReason}
          </div>
        )}

        {/* Default Browser Model Selection + Cache Manager */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-950">
                Browser-Compatible Voice Cloning Models &amp; Offline Cache
              </h3>
              <p className="text-[11px] text-zinc-500">
                Select your default primary model or pre-download weights now for offline synthesis.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleClearCache()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear All Cached Weights
            </button>
          </div>

          {precacheProgress && (
            <div className="border border-orange-200 bg-orange-50 rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-orange-950">{precacheProgress.detail}</span>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-orange-800">{precacheProgress.percent}%</span>
                  <button
                    type="button"
                    onClick={() => precacheAbort?.abort()}
                    className="px-2 py-0.5 text-[11px] bg-white border border-orange-300 rounded text-orange-900 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
              <div className="w-full h-1.5 bg-orange-200 rounded-full overflow-hidden">
                <div
                  className="h-full bg-orange-600 transition-all"
                  style={{ width: `${precacheProgress.percent}%` }}
                />
              </div>
            </div>
          )}

          {browserErr && (
            <div className="border border-red-200 bg-red-50 text-red-900 rounded-lg p-3 text-xs">
              {browserErr}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {(Object.keys(BROWSER_CLONE_MODELS) as BrowserCloneModelId[]).map((id) => {
              const spec = BROWSER_CLONE_MODELS[id];
              const status = cacheStatuses.find((s) => s.modelId === id);
              const isSelected = config.preferredModel === id;
              return (
                <div
                  key={id}
                  className={`border rounded-xl p-4 space-y-2.5 flex flex-col justify-between ${
                    isSelected ? "border-orange-500 bg-orange-50/30" : "border-zinc-200 bg-white"
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-semibold text-zinc-950">{spec.name}</span>
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-700 shrink-0">
                        {spec.totalSizeLabel}
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-600">{spec.languageSummary}</div>
                    <div className="text-[11px] text-zinc-500">
                      <strong>Hindi:</strong> {spec.hindiSupport}
                    </div>
                    <div className="text-[11px] text-zinc-500">
                      <strong>License:</strong> {spec.licenseSummary}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums pt-0.5">
                      Cache:{" "}
                      {status?.readyOffline ? (
                        <span className="text-emerald-700 font-semibold">
                          OFFLINE READY ({status.cachedFiles}/{status.totalFiles})
                        </span>
                      ) : (
                        <span className="text-zinc-600">
                          {status ? `${status.cachedFiles}/${status.totalFiles} files cached` : "Not cached yet"}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-zinc-100">
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateConfig({
                          ...config,
                          executionRuntime: "browser-native",
                          preferredModel: id,
                        })
                      }
                      className={`flex-1 px-2.5 py-1.5 text-[11px] font-medium rounded-lg cursor-pointer ${
                        isSelected
                          ? "bg-zinc-950 text-white"
                          : "bg-zinc-100 text-zinc-900 hover:bg-zinc-200"
                      }`}
                    >
                      {isSelected ? "Active Default" : "Use Model"}
                    </button>
                    {!status?.readyOffline ? (
                      <button
                        type="button"
                        disabled={Boolean(precacheAbort)}
                        onClick={() => void handlePrecacheModel(id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white rounded-lg cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        Cache Offline
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleClearCache(id)}
                        className="px-2 py-1.5 text-[11px] text-zinc-600 hover:text-red-700 border border-zinc-200 rounded-lg cursor-pointer"
                      >
                        Evict
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 2. Audio Pipeline Self-Test + Architecture Licensing Matrix */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-zinc-950">
                Engine &amp; Encoder Self-Test
              </h3>
              <p className="text-xs text-zinc-500 mt-0.5">
                Verifies WebAudio WAV &amp; 320 kbps LAME MP3 export readiness offline in browser.
              </p>
            </div>
            <button
              type="button"
              disabled={isTestingAudio}
              onClick={() => void handleGenerateTestAudio()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              {isTestingAudio ? "Synthesizing..." : "Generate Test Audio"}
            </button>
          </div>

          {testSummary && (
            <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-3 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{testSummary}</span>
            </div>
          )}
          {testAudioUrl && (
            <WaveformPlayer
              audioDataUrl={testAudioUrl}
              title="Sonance Pipeline Test Tone"
              compact
              downloadName="sonance-pipeline-test"
            />
          )}
        </div>

        <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-3">
          <h3 className="text-sm font-semibold text-zinc-950">
            Browser &amp; Expert Engine Commercial Licensing Comparison
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11px] border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 text-zinc-500">
                  <th className="py-1.5 pr-2 font-medium">Engine</th>
                  <th className="py-1.5 pr-2 font-medium">Browser Direct</th>
                  <th className="py-1.5 pr-2 font-medium">Commercial License</th>
                  <th className="py-1.5 font-medium">Hindi / Hinglish</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 text-zinc-700">
                <tr>
                  <td className="py-2 pr-2 font-medium text-zinc-950">Chatterbox Multilingual ONNX</td>
                  <td className="py-2 pr-2 text-emerald-700 font-mono">YES (WebGPU)</td>
                  <td className="py-2 pr-2">MIT (Commercial OK)</td>
                  <td className="py-2">HI + EN + Hinglish</td>
                </tr>
                <tr>
                  <td className="py-2 pr-2 font-medium text-zinc-950">Pocket TTS Hindi ONNX (107MB)</td>
                  <td className="py-2 pr-2 text-emerald-700 font-mono">YES (WASM CPU)</td>
                  <td className="py-2 pr-2">CC-BY-4.0 Attribution</td>
                  <td className="py-2">Devanagari Hindi</td>
                </tr>
                <tr>
                  <td className="py-2 pr-2 font-medium text-zinc-950">Pocket TTS English ONNX (140MB)</td>
                  <td className="py-2 pr-2 text-emerald-700 font-mono">YES (WASM CPU)</td>
                  <td className="py-2 pr-2">CC-BY-4.0 + MIT</td>
                  <td className="py-2">English (Cross-Lingual)</td>
                </tr>
                <tr>
                  <td className="py-2 pr-2 font-medium text-zinc-950">WeSpeaker ResNet34-LM (6.7MB)</td>
                  <td className="py-2 pr-2 text-emerald-700 font-mono">YES (WASM)</td>
                  <td className="py-2 pr-2">CC-BY-4.0 (Verifier)</td>
                  <td className="py-2">Speaker Similarity</td>
                </tr>
                <tr>
                  <td className="py-2 pr-2 font-medium text-zinc-950">Python IndicF5 / Chatterbox</td>
                  <td className="py-2 pr-2 text-zinc-500 font-mono">Optional Server</td>
                  <td className="py-2 pr-2">MIT (Zero keys in browser mode)</td>
                  <td className="py-2">Optional Local GPU</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-zinc-500 pt-1">
            Commercial Attribution Notice: Pocket TTS weights &amp; WeSpeaker are CC-BY-4.0 (credit Kyutai, AI4Bharat IndicVoices, saryps-labs, &amp; WeSpeaker). Chatterbox Multilingual ONNX is MIT. Always obtain consent from any cloned speaker.
          </p>
        </div>
      </div>

      {/* 3. Optional Expert Mode: Self-Hosted Python Backend */}
      <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-xs font-mono uppercase tracking-wider text-zinc-500">
              Optional Expert Mode (Not Required for Live Website)
            </div>
            <h3 className="text-sm font-semibold text-zinc-950">
              Self-Hosted Python GPU Backend Configuration
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setShowExpertPython((v) => !v)}
            className="px-3 py-1.5 text-xs font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg cursor-pointer"
          >
            {showExpertPython ? "Hide Expert Settings" : "Configure Optional Python Server"}
          </button>
        </div>

        {showExpertPython && (
          <div className="space-y-4 pt-2 border-t border-zinc-100">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="md:col-span-2">
                <label className="text-xs font-medium text-zinc-700 block mb-1.5">
                  Optional Python Backend URL (Localhost or HTTPS Tunnel)
                </label>
                <input
                  type="url"
                  value={config.backendUrl}
                  onChange={(e) => onUpdateConfig({ ...config, backendUrl: e.target.value })}
                  placeholder="http://127.0.0.1:8000"
                  className="w-full text-sm font-mono bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-zinc-700 block mb-1.5">
                  Optional Bearer Token
                </label>
                <input
                  type="password"
                  value={config.authToken || ""}
                  onChange={(e) => onUpdateConfig({ ...config, authToken: e.target.value })}
                  placeholder="SONANCE_CLONE_API_KEY"
                  className="w-full text-sm font-mono bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-medium text-zinc-700 block mb-1.5">
                  Expert Python Model
                </label>
                <select
                  value={
                    config.preferredModel === "chatterbox-multilingual" ||
                    config.preferredModel === "indicf5"
                      ? config.preferredModel
                      : "chatterbox-multilingual"
                  }
                  onChange={(e) =>
                    onUpdateConfig({
                      ...config,
                      executionRuntime: "expert-python-server",
                      preferredModel: e.target.value as LocalCloneModelId,
                    })
                  }
                  className="w-full text-sm bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-950"
                >
                  <option value="chatterbox-multilingual">
                    Python Chatterbox Multilingual (MIT · 23 Languages)
                  </option>
                  <option value="indicf5">
                    Python AI4Bharat IndicF5 (MIT · Optional Self-Hosted · Needs Transcript)
                  </option>
                </select>
              </div>

              <div className="flex items-end gap-2">
                <button
                  type="button"
                  disabled={isTestingConn}
                  onClick={() => void handleTestConnection()}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isTestingConn ? "animate-spin" : ""}`} />
                  {isTestingConn ? "Testing..." : "Test Optional Python Server"}
                </button>
              </div>
            </div>

            <div className="bg-zinc-50 border border-zinc-200 rounded-lg p-3 text-xs text-zinc-700 flex items-start gap-2.5">
              <Terminal className="w-4 h-4 text-zinc-500 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold text-zinc-900">Expert Windows / Linux Server Setup</div>
                <div className="font-mono text-[11px] text-zinc-600">
                  Windows: python-backend\install_windows.bat → start.bat (Port 8000)
                </div>
                <div className="font-mono text-[11px] text-zinc-600">
                  Linux/macOS: cd python-backend &amp;&amp; ./start.sh
                </div>
              </div>
            </div>

            {connError && (
              <div className="border border-red-200 bg-red-50 text-red-900 rounded-lg p-3.5 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>{connError}</div>
              </div>
            )}

            {health && (
              <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-3">
                Python server online: <strong>{health.device.toUpperCase()}</strong>{" "}
                {health.gpu_name ? `(${health.gpu_name})` : ""} · {health.cpu_cores} cores · FFmpeg{" "}
                {health.ffmpeg_available ? "OK" : "Missing"}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4. Runtime Generation Diagnostics Table */}
      <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-orange-600" />
            <h3 className="text-sm font-semibold text-zinc-950 tabular-nums">
              Generation &amp; Request Diagnostics ({diagnosticsHistory.length})
            </h3>
          </div>
          {diagnosticsHistory.length > 0 && (
            <button
              type="button"
              onClick={onClearDiagnostics}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-zinc-600 hover:text-red-600 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Log
            </button>
          )}
        </div>

        {diagnosticsHistory.length === 0 ? (
          <div className="text-xs text-zinc-500 bg-zinc-50 border border-zinc-200 rounded-lg p-4">
            No generation telemetry recorded yet. Generate cloned speech or run a pipeline check to inspect executed models, runtime modes, sample rates, and latencies.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse tabular-nums">
              <thead>
                <tr className="border-b border-zinc-200 text-zinc-500 text-[11px]">
                  <th className="py-2 pr-3 font-medium">Request ID</th>
                  <th className="py-2 pr-3 font-medium">Engine / Runtime</th>
                  <th className="py-2 pr-3 font-medium">True Clone</th>
                  <th className="py-2 pr-3 font-medium">Sample Rate</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 font-medium">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {diagnosticsHistory.map((d) => (
                  <tr key={`${d.requestId}-${d.timestamp}`}>
                    <td className="py-2 pr-3 font-mono text-[11px] text-zinc-700">
                      {d.requestId}
                    </td>
                    <td className="py-2 pr-3">
                      <div className="font-medium text-zinc-950">{d.engineLabel}</div>
                      <div className="text-[11px] text-zinc-500">
                        {d.provider} ({d.localVsCloud})
                      </div>
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      {d.supportsReferenceCloning ? "YES" : "NO"}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      {d.outputSampleRate / 1000} kHz{d.isUpsampled ? " (Upsampled)" : ""}
                    </td>
                    <td className="py-2 pr-3">
                      <span
                        className={`font-mono text-[11px] uppercase ${
                          d.status === "success"
                            ? "text-emerald-700"
                            : d.status === "failed"
                              ? "text-red-700"
                              : "text-amber-700"
                        }`}
                      >
                        {d.status} ({d.durationMs}ms)
                      </span>
                    </td>
                    <td className="py-2 text-[11px] text-zinc-600 max-w-xs truncate">
                      {d.errorMessage || d.knownRequestLimits}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
