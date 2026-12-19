import {
  precacheBrowserModel,
  synthesizeWithBrowserEngine,
  transcribeAudioLocalBrowser,
  verifySpeakerIdentityWeSpeaker,
  type BrowserProgressEvent,
} from "../utils/browserCloneEngine";
import {
  clearBrowserModelCache,
  getAllBrowserCacheStatuses,
  probeBrowserHardware,
  type BrowserCloneModelId,
} from "../utils/browserCloneModels";

type WorkerRequest =
  | {
      id: string;
      type: "synthesize";
      payload: {
        modelId: BrowserCloneModelId;
        text: string;
        language: "hi" | "en" | "hinglish" | "auto";
        referenceWavBuffer: ArrayBuffer;
        exaggeration?: number;
        temperature?: number;
        repetitionPenalty?: number;
        lsdSteps?: number;
        preferWebGpu?: boolean;
        ortWasmBaseUrl?: string;
      };
    }
  | {
      id: string;
      type: "precache";
      payload: {
        modelId: BrowserCloneModelId;
      };
    }
  | {
      id: string;
      type: "verify-speaker";
      payload: {
        referenceWavBuffer: ArrayBuffer;
        generatedWavBuffer: ArrayBuffer;
        ortWasmBaseUrl?: string;
      };
    }
  | {
      id: string;
      type: "transcribe";
      payload: {
        wavBuffer: ArrayBuffer;
        languageHint?: "hi" | "en" | "hinglish" | "auto";
        preferWebGpu?: boolean;
        ortWasmBaseUrl?: string;
      };
    }
  | {
      id: string;
      type: "cache-status";
    }
  | {
      id: string;
      type: "clear-cache";
      payload?: { modelId?: BrowserCloneModelId };
    }
  | {
      id: string;
      type: "probe-hardware";
    }
  | {
      id: string;
      type: "cancel";
    };

const activeControllers = new Map<string, AbortController>();

function postProgress(id: string, event: BrowserProgressEvent): void {
  self.postMessage({ id, type: "progress", event });
}

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === "cancel") {
    const ctrl = activeControllers.get(msg.id);
    if (ctrl) {
      ctrl.abort();
      activeControllers.delete(msg.id);
    }
    return;
  }

  const controller = new AbortController();
  activeControllers.set(msg.id, controller);

  try {
    if (msg.type === "probe-hardware") {
      const result = await probeBrowserHardware();
      self.postMessage({ id: msg.id, type: "result", result });
      return;
    }

    if (msg.type === "cache-status") {
      const result = await getAllBrowserCacheStatuses();
      self.postMessage({ id: msg.id, type: "result", result });
      return;
    }

    if (msg.type === "clear-cache") {
      await clearBrowserModelCache(msg.payload?.modelId);
      const statuses = await getAllBrowserCacheStatuses();
      self.postMessage({ id: msg.id, type: "result", result: statuses });
      return;
    }

    if (msg.type === "precache") {
      await precacheBrowserModel(
        msg.payload.modelId,
        (event) => postProgress(msg.id, event),
        controller.signal
      );
      const statuses = await getAllBrowserCacheStatuses();
      self.postMessage({ id: msg.id, type: "result", result: statuses });
      return;
    }

    if (msg.type === "verify-speaker") {
      const result = await verifySpeakerIdentityWeSpeaker(
        new Uint8Array(msg.payload.referenceWavBuffer),
        new Uint8Array(msg.payload.generatedWavBuffer),
        msg.payload.ortWasmBaseUrl,
        (event) => postProgress(msg.id, event)
      );
      self.postMessage({ id: msg.id, type: "result", result });
      return;
    }

    if (msg.type === "transcribe") {
      const result = await transcribeAudioLocalBrowser({
        wavBytes: new Uint8Array(msg.payload.wavBuffer),
        languageHint: msg.payload.languageHint,
        preferWebGpu: msg.payload.preferWebGpu,
        ortWasmBaseUrl: msg.payload.ortWasmBaseUrl,
        signal: controller.signal,
        onProgress: (event) => postProgress(msg.id, event),
      });
      self.postMessage({ id: msg.id, type: "result", result });
      return;
    }

    if (msg.type === "synthesize") {
      const res = await synthesizeWithBrowserEngine({
        modelId: msg.payload.modelId,
        text: msg.payload.text,
        language: msg.payload.language,
        referenceWavBytes: new Uint8Array(msg.payload.referenceWavBuffer),
        exaggeration: msg.payload.exaggeration,
        temperature: msg.payload.temperature,
        repetitionPenalty: msg.payload.repetitionPenalty,
        lsdSteps: msg.payload.lsdSteps,
        preferWebGpu: msg.payload.preferWebGpu,
        ortWasmBaseUrl: msg.payload.ortWasmBaseUrl,
        signal: controller.signal,
        onProgress: (event) => postProgress(msg.id, event),
      });

      const wavCopy = res.wavBytes.slice().buffer;
      (self as unknown as { postMessage: (m: unknown, transfer?: Transferable[]) => void }).postMessage(
        {
          id: msg.id,
          type: "result",
          result: {
            wavBuffer: wavCopy,
            sampleRate: res.sampleRate,
            durationSec: res.durationSec,
            elapsedMs: res.elapsedMs,
            executionProvider: res.executionProvider,
            modelId: res.modelId,
            modelLabel: res.modelLabel,
            languageUsed: res.languageUsed,
            warnings: res.warnings,
            unkTokenCount: res.unkTokenCount,
          },
        },
        [wavCopy]
      );
    }
  } catch (err) {
    const isAbort =
      (err instanceof DOMException && err.name === "AbortError") ||
      (err instanceof Error && err.name === "AbortError");
    self.postMessage({
      id: msg.id,
      type: "error",
      aborted: isAbort,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    activeControllers.delete(msg.id);
  }
};
