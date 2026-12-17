export interface MicRecordingResult {
  blob: Blob;
  dataUrl: string;
  base64: string;
  mimeType: string;
  fileName: string;
  durationSec: number;
}

export interface ActiveMicSession {
  stop: () => Promise<MicRecordingResult>;
  cancel: () => void;
}

function pickSupportedRecorderMime(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
    "audio/ogg",
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // ignore invalid mime checks
    }
  }
  return "";
}

function cleanMimeType(rawMime: string): string {
  const base = (rawMime || "audio/webm").split(";")[0].trim().toLowerCase();
  if (base.includes("mp4") || base.includes("aac") || base.includes("m4a")) return "audio/mp4";
  if (base.includes("ogg")) return "audio/ogg";
  if (base.includes("wav")) return "audio/wav";
  return "audio/webm";
}

function extensionForMime(mime: string): string {
  if (mime === "audio/mp4") return "m4a";
  if (mime === "audio/ogg") return "ogg";
  if (mime === "audio/wav") return "wav";
  return "webm";
}

export function formatMicError(err: unknown): string {
  const domErr = err as { name?: string; message?: string };
  const name = domErr?.name || "";
  const msg = (domErr?.message || "").toLowerCase();

  if (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    name === "SecurityError" ||
    msg.includes("permission") ||
    msg.includes("not allowed")
  ) {
    return "Microphone permission was blocked. Click the lock/mic icon in your browser address bar to allow microphone access—or if viewing inside an embedded preview frame, open your Netlify URL directly in a browser tab.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || msg.includes("requested device not found")) {
    return "No microphone was detected on this device. Connect a microphone or upload an MP3/WAV file instead.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Microphone is busy in another application or browser tab. Close the other audio app and try again.";
  }
  if (domErr?.message) {
    return domErr.message;
  }
  return "Could not access the microphone in this browser.";
}

function blobToBase64Pair(blob: Blob): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const idx = dataUrl.indexOf(",");
      resolve({
        dataUrl,
        base64: idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl,
      });
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read recorded audio."));
    reader.readAsDataURL(blob);
  });
}

async function encodePcmToWavBlob(chunks: Float32Array[], sampleRate: number): Promise<Blob> {
  let totalLength = 0;
  for (const c of chunks) totalLength += c.length;
  const pcm = new Float32Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    pcm.set(c, offset);
    offset += c.length;
  }

  const bytesPerSample = 2;
  const dataSize = pcm.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let writePos = 44;
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(writePos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    writePos += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export async function startMicRecording(): Promise<ActiveMicSession> {
  if (typeof window !== "undefined" && !window.isSecureContext) {
    throw new Error("Microphone recording requires HTTPS.");
  }
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      "Microphone capture is unavailable in this browser context. Allow microphone permissions or open the app over HTTPS."
    );
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const startedAt = Date.now();
  const stopTracks = () => {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  };

  // Prefer native MediaRecorder when supported; fallback to WebAudio WAV capture if unavailable
  if (typeof MediaRecorder !== "undefined") {
    const selectedMime = pickSupportedRecorderMime();
    let recorder: MediaRecorder;
    try {
      recorder = selectedMime
        ? new MediaRecorder(stream, { mimeType: selectedMime })
        : new MediaRecorder(stream);
    } catch {
      recorder = new MediaRecorder(stream);
    }

    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        chunks.push(e.data);
      }
    };

    recorder.start(250);

    return {
      cancel: () => {
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          // ignore
        }
        stopTracks();
      },
      stop: () =>
        new Promise<MicRecordingResult>((resolve, reject) => {
          recorder.onerror = () => {
            stopTracks();
            reject(new Error("Microphone recording failed while saving audio."));
          };
          recorder.onstop = async () => {
            stopTracks();
            try {
              const finalMime = cleanMimeType(recorder.mimeType || selectedMime || "audio/webm");
              const blob = new Blob(chunks, { type: finalMime });
              if (blob.size === 0) {
                reject(new Error("No microphone audio was captured. Speak closer to the mic and record for at least 1 second."));
                return;
              }
              const { base64, dataUrl } = await blobToBase64Pair(blob);
              const timestamp = new Date()
                .toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                .replace(/[:\s]/g, "-");
              resolve({
                blob,
                dataUrl,
                base64,
                mimeType: finalMime,
                fileName: `mic-recording-${timestamp}.${extensionForMime(finalMime)}`,
                durationSec: Math.max(0.5, (Date.now() - startedAt) / 1000),
              });
            } catch (err) {
              reject(err);
            }
          };

          if (recorder.state === "inactive") {
            stopTracks();
            reject(new Error("Recording stopped unexpectedly."));
            return;
          }
          try {
            if (typeof recorder.requestData === "function") {
              recorder.requestData();
            }
          } catch {
            // ignore
          }
          recorder.stop();
        }),
    };
  }

  // Fallback WebAudio WAV recorder for browsers without MediaRecorder
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const pcmChunks: Float32Array[] = [];
  processor.onaudioprocess = (ev) => {
    pcmChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
  };
  source.connect(processor);
  processor.connect(ctx.destination);

  const cleanupAudio = () => {
    try {
      processor.disconnect();
      source.disconnect();
      void ctx.close();
    } catch {
      // ignore
    }
    stopTracks();
  };

  return {
    cancel: cleanupAudio,
    stop: async () => {
      const rate = ctx.sampleRate || 44100;
      cleanupAudio();
      if (pcmChunks.length === 0) {
        throw new Error("No microphone audio was captured.");
      }
      const blob = await encodePcmToWavBlob(pcmChunks, rate);
      const { base64, dataUrl } = await blobToBase64Pair(blob);
      const timestamp = new Date()
        .toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        .replace(/[:\s]/g, "-");
      return {
        blob,
        dataUrl,
        base64,
        mimeType: "audio/wav",
        fileName: `mic-recording-${timestamp}.wav`,
        durationSec: Math.max(0.5, (Date.now() - startedAt) / 1000),
      };
    },
  };
}
