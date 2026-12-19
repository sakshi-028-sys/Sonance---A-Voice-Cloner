import { Mp3Encoder } from "@breezystack/lamejs";

export function dataUrlToObjectUrl(dataUrl: string): string | null {
  try {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
    if (!match) return null;
    const mime = match[1];
    const cleanB64 = match[2].replace(/\s+/g, "");
    const bin = atob(cleanB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  } catch {
    return null;
  }
}

function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer | null {
  try {
    const b64Match = dataUrl.match(/^data:[^;]*;base64,(.+)$/s);
    if (b64Match) {
      const cleanB64 = b64Match[1].replace(/\s+/g, "");
      const bin = atob(cleanB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return bytes.buffer;
    }
    if (dataUrl.startsWith("data:")) {
      const commaIdx = dataUrl.indexOf(",");
      if (commaIdx >= 0) {
        const text = decodeURIComponent(dataUrl.slice(commaIdx + 1));
        return new TextEncoder().encode(text).buffer;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function decodeAudioDataUrl(dataUrl: string): Promise<AudioBuffer> {
  if (!dataUrl) {
    throw new Error("Audio data is empty.");
  }
  let arrayBuffer = dataUrlToArrayBuffer(dataUrl);
  if (!arrayBuffer) {
    const response = await fetch(dataUrl);
    if (!response.ok) {
      throw new Error(`Could not load audio (${response.status}).`);
    }
    arrayBuffer = await response.arrayBuffer();
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await ctx.close();
  }
}

function floatToInt16(float32: Float32Array): Int16Array {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export async function convertAudioDataUrlToMp3(
  audioDataUrl: string,
  kbps = 320
): Promise<{ blob: Blob; dataUrl: string }> {
  const buffer = await decodeAudioDataUrl(audioDataUrl);
  const channels = Math.min(2, buffer.numberOfChannels);
  const encoder = new Mp3Encoder(channels, buffer.sampleRate, kbps);

  const left = floatToInt16(buffer.getChannelData(0));
  const right = channels === 2 ? floatToInt16(buffer.getChannelData(1)) : undefined;

  const mp3Parts: Uint8Array[] = [];
  const blockSize = 1152;
  for (let i = 0; i < left.length; i += blockSize) {
    const leftChunk = left.subarray(i, i + blockSize);
    const rightChunk = right ? right.subarray(i, i + blockSize) : undefined;
    const encoded = encoder.encodeBuffer(leftChunk, rightChunk);
    if (encoded.length > 0) {
      mp3Parts.push(new Uint8Array(encoded));
    }
  }
  const flushed = encoder.flush();
  if (flushed.length > 0) {
    mp3Parts.push(new Uint8Array(flushed));
  }

  const blob = new Blob(mp3Parts as BlobPart[], { type: "audio/mpeg" });
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  return { blob, dataUrl };
}

export function extractWaveformPeaks(buffer: AudioBuffer, bars = 72): number[] {
  const channel = buffer.getChannelData(0);
  const blockSize = Math.max(1, Math.floor(channel.length / bars));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < bars; i++) {
    const start = i * blockSize;
    const end = Math.min(channel.length, start + blockSize);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const abs = Math.abs(channel[j]);
      if (abs > peak) peak = abs;
    }
    if (peak > maxPeak) maxPeak = peak;
    peaks.push(peak);
  }

  return peaks.map((p) => Math.max(0.08, p / maxPeak));
}

export interface WaveformEnvelope {
  peaks: number[];
  rms: number[];
  speechActive: boolean[];
}

export function extractWaveformEnvelope(buffer: AudioBuffer, bars = 180): WaveformEnvelope {
  const channel = buffer.getChannelData(0);
  const blockSize = Math.max(1, Math.floor(channel.length / bars));
  const rawPeaks: number[] = [];
  const rawRms: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < bars; i++) {
    const start = i * blockSize;
    const end = Math.min(channel.length, start + blockSize);
    let peak = 0;
    let sumSq = 0;
    const count = Math.max(1, end - start);
    for (let j = start; j < end; j++) {
      const s = channel[j];
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
      sumSq += s * s;
    }
    const rmsVal = Math.sqrt(sumSq / count);
    if (peak > maxPeak) maxPeak = peak;
    rawPeaks.push(peak);
    rawRms.push(rmsVal);
  }

  return {
    peaks: rawPeaks.map((p) => Math.max(0.04, p / maxPeak)),
    rms: rawRms.map((r) => Math.max(0.02, r / maxPeak)),
    speechActive: rawRms.map((r) => r > 0.018),
  };
}

export function encodeWavFromAudioBuffer(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const length = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = length * blockAlign;
  const totalSize = 44 + dataSize;

  const arrayBuffer = new ArrayBuffer(totalSize);
  const view = new DataView(arrayBuffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i]));
      const int16 = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: "audio/wav" });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Failed to encode audio blob."));
    reader.readAsDataURL(blob);
  });
}

export interface VoiceCloneCalibration {
  rateCalibration?: number;
  pitchSemitones?: number;
  spectralMatch?: "Warm/Deep" | "Balanced" | "Bright/Crisp";
  targetSampleRate?: 24000 | 48000;
  lufsTarget?: -16 | -14 | -18;
  noiseReduce?: boolean;
}

export interface MasteredAudioResult {
  dataUrl: string;
  durationSec: number;
  nativeSampleRate: number;
  outputSampleRate: number;
  isUpsampled: boolean;
}

function applySafeLoudnessNormalization(samples: Float32Array, targetLufs = -16): void {
  if (samples.length === 0) return;
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms < 1e-4 || peak < 1e-4) return;
  // Approximate integrated LUFS from RMS (-3 dB offset baseline on speech)
  const targetRms = Math.pow(10, targetLufs / 20);
  const desiredGain = targetRms / rms;
  const maxSafeGain = 0.94 / peak;
  const gain = Math.min(3.2, desiredGain, maxSafeGain);
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i] * gain;
    samples[i] =
      Math.abs(x) > 0.92
        ? Math.sign(x) * (0.92 + 0.04 * Math.tanh((Math.abs(x) - 0.92) / 0.1))
        : x;
  }
}

export async function concatenateAudioSegmentsWav(
  segments: Array<{ audioDataUrl: string; pauseAfterMs?: number }>,
  targetSampleRate = 24000
): Promise<{ dataUrl: string; durationSec: number; sampleRate: number }> {
  const valid = segments.filter((s) => Boolean(s.audioDataUrl));
  if (valid.length === 0) {
    throw new Error("No audio segments available to merge.");
  }

  const decodedList = await Promise.all(
    valid.map(async (seg) => ({
      buffer: await decodeAudioDataUrl(seg.audioDataUrl),
      pauseAfterMs: Math.max(0, Math.min(5000, seg.pauseAfterMs ?? 250)),
    }))
  );

  // Resample each segment to uniform targetSampleRate mono first
  const monoChunks: Float32Array[] = [];
  let totalSamples = 0;

  for (let idx = 0; idx < decodedList.length; idx++) {
    const { buffer, pauseAfterMs } = decodedList[idx];
    let chunk: Float32Array;
    if (buffer.sampleRate === targetSampleRate) {
      chunk = buffer.getChannelData(0);
    } else {
      const frames = Math.max(1, Math.ceil(buffer.duration * targetSampleRate));
      const offline = new OfflineAudioContext(1, frames, targetSampleRate);
      const src = offline.createBufferSource();
      src.buffer = buffer;
      src.connect(offline.destination);
      src.start(0);
      const resampled = await offline.startRendering();
      chunk = resampled.getChannelData(0);
    }
    monoChunks.push(chunk);
    totalSamples += chunk.length;

    if (idx < decodedList.length - 1 && pauseAfterMs > 0) {
      const pauseSamples = Math.floor((pauseAfterMs / 1000) * targetSampleRate);
      if (pauseSamples > 0) {
        monoChunks.push(new Float32Array(pauseSamples));
        totalSamples += pauseSamples;
      }
    }
  }

  const mergedBuffer = new AudioBuffer({
    length: Math.max(1, totalSamples),
    numberOfChannels: 1,
    sampleRate: targetSampleRate,
  });
  const out = mergedBuffer.getChannelData(0);
  let cursor = 0;
  for (const chunk of monoChunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }

  const blob = encodeWavFromAudioBuffer(mergedBuffer);
  return {
    dataUrl: await blobToDataUrl(blob),
    durationSec: mergedBuffer.duration,
    sampleRate: targetSampleRate,
  };
}

function olaStretchMono(input: Float32Array, sampleRate: number, stretchRatio: number): Float32Array {
  if (Math.abs(stretchRatio - 1.0) < 0.01 || input.length < sampleRate * 0.1) {
    return input;
  }
  const winSize = Math.max(256, Math.round(sampleRate * 0.028));
  const synthesisHop = Math.max(64, Math.floor(winSize / 4));
  const analysisHop = Math.max(32, synthesisHop / stretchRatio);
  const outLength = Math.max(1, Math.round(input.length * stretchRatio));
  const output = new Float32Array(outLength + winSize);
  const norm = new Float32Array(outLength + winSize);

  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  let readPos = 0;
  let writePos = 0;
  while (writePos < outLength && Math.floor(readPos) < input.length) {
    const r0 = Math.floor(readPos);
    const frac = readPos - r0;
    for (let i = 0; i < winSize; i++) {
      const idx = r0 + i;
      const s0 = idx < input.length ? input[idx] : 0;
      const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
      const sample = (s0 + (s1 - s0) * frac) * hann[i];
      output[writePos + i] += sample;
      norm[writePos + i] += hann[i];
    }
    readPos += analysisHop;
    writePos += synthesisHop;
  }

  const trimmed = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    trimmed[i] = norm[i] > 1e-4 ? output[i] / norm[i] : output[i];
  }
  return trimmed;
}

export async function masterVoiceWav(
  audioDataUrl: string,
  preset: "raw-reference" | "studio-pure" | "reel-punch" | "warm-friendly" | "raw",
  rateOrCalibration: number | VoiceCloneCalibration = 1.0
): Promise<MasteredAudioResult> {
  const inputBuffer = await decodeAudioDataUrl(audioDataUrl);
  if (inputBuffer.length === 0 || inputBuffer.duration <= 0) {
    throw new Error("Decoded audio is empty.");
  }

  const nativeSampleRate = inputBuffer.sampleRate || 24000;
  const cal: VoiceCloneCalibration =
    typeof rateOrCalibration === "number"
      ? { rateCalibration: rateOrCalibration }
      : rateOrCalibration || {};
  const safeRate = Math.min(1.12, Math.max(0.9, cal.rateCalibration || 1.0));
  const safePitchSemitones = Math.min(3.0, Math.max(-3.0, cal.pitchSemitones || 0));
  const pitchFactor = Math.abs(safePitchSemitones) >= 0.12 ? Math.pow(2, safePitchSemitones / 12) : 1.0;

  const isRawIdentity = preset === "raw" || preset === "raw-reference";

  let workingBuffer: AudioBuffer = inputBuffer;
  if (!isRawIdentity && pitchFactor !== 1.0) {
    const stretchedMono = olaStretchMono(inputBuffer.getChannelData(0), inputBuffer.sampleRate, pitchFactor);
    const stretchBuf = new AudioBuffer({
      length: stretchedMono.length,
      numberOfChannels: 1,
      sampleRate: inputBuffer.sampleRate,
    });
    stretchBuf.getChannelData(0).set(stretchedMono);
    workingBuffer = stretchBuf;
  }

  const effectivePlaybackRate = safeRate * (!isRawIdentity ? pitchFactor : 1.0);

  // Raw / Raw Reference: preserve speaker timbre strictly without artificial EQ/formant alteration
  if (isRawIdentity) {
    const requestedRate = cal.targetSampleRate || nativeSampleRate;
    const needsRateChange = Math.abs(safeRate - 1.0) >= 0.005 || requestedRate !== nativeSampleRate;
    const needsFilter = Boolean(cal.noiseReduce) || typeof cal.lufsTarget === "number";

    if (preset === "raw" && !needsRateChange && !cal.noiseReduce) {
      return {
        dataUrl: audioDataUrl,
        durationSec: inputBuffer.duration,
        nativeSampleRate,
        outputSampleRate: nativeSampleRate,
        isUpsampled: false,
      };
    }

    const outRate = requestedRate;
    const rawFrames = Math.max(1, Math.ceil((inputBuffer.duration / safeRate) * outRate));
    const rawOffline = new OfflineAudioContext(1, rawFrames, outRate);
    const rawSrc = rawOffline.createBufferSource();
    rawSrc.buffer = inputBuffer;
    rawSrc.playbackRate.value = safeRate;

    if (cal.noiseReduce) {
      const hp = rawOffline.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 85;
      hp.Q.value = 0.7;
      rawSrc.connect(hp);
      hp.connect(rawOffline.destination);
    } else {
      rawSrc.connect(rawOffline.destination);
    }

    rawSrc.start(0);
    const rawRendered = await rawOffline.startRendering();
    if (needsFilter) {
      applySafeLoudnessNormalization(rawRendered.getChannelData(0), cal.lufsTarget || -16);
    }
    const rawBlob = encodeWavFromAudioBuffer(rawRendered);
    return {
      dataUrl: await blobToDataUrl(rawBlob),
      durationSec: rawRendered.duration,
      nativeSampleRate,
      outputSampleRate: outRate,
      isUpsampled: outRate > nativeSampleRate,
    };
  }

  // Studio Pure: Uncolored studio chain (optional 48kHz upsampling + 35Hz DC filter)
  if (preset === "studio-pure") {
    const pureRate = cal.targetSampleRate || 48000;
    const pureFrames = Math.max(1, Math.ceil((workingBuffer.duration / effectivePlaybackRate) * pureRate));
    const pureOffline = new OfflineAudioContext(1, pureFrames, pureRate);
    const pureSrc = pureOffline.createBufferSource();
    pureSrc.buffer = workingBuffer;
    pureSrc.playbackRate.value = effectivePlaybackRate;

    const subFilter = pureOffline.createBiquadFilter();
    subFilter.type = "highpass";
    subFilter.frequency.value = cal.noiseReduce ? 80 : 35;
    subFilter.Q.value = 0.7;

    let tailNode: AudioNode = subFilter;
    pureSrc.connect(subFilter);

    if (cal.spectralMatch === "Warm/Deep") {
      const chest = pureOffline.createBiquadFilter();
      chest.type = "peaking";
      chest.frequency.value = 165;
      chest.Q.value = 0.8;
      chest.gain.value = 2.0;
      const soften = pureOffline.createBiquadFilter();
      soften.type = "highshelf";
      soften.frequency.value = 6500;
      soften.gain.value = -1.6;
      tailNode.connect(chest);
      chest.connect(soften);
      tailNode = soften;
    } else if (cal.spectralMatch === "Bright/Crisp") {
      const presence = pureOffline.createBiquadFilter();
      presence.type = "peaking";
      presence.frequency.value = 3600;
      presence.Q.value = 0.9;
      presence.gain.value = 2.1;
      tailNode.connect(presence);
      tailNode = presence;
    }

    tailNode.connect(pureOffline.destination);
    pureSrc.start(0);
    const pureRendered = await pureOffline.startRendering();
    applySafeLoudnessNormalization(pureRendered.getChannelData(0), cal.lufsTarget || -16);
    const pureBlob = encodeWavFromAudioBuffer(pureRendered);
    return {
      dataUrl: await blobToDataUrl(pureBlob),
      durationSec: pureRendered.duration,
      nativeSampleRate,
      outputSampleRate: pureRate,
      isUpsampled: pureRate > nativeSampleRate,
    };
  }

  // Respect requested sample rate or default 48 kHz for crisp high-frequency EQ & dynamics
  const targetRate = cal.targetSampleRate || 48000;
  const frameCount = Math.max(1, Math.ceil((workingBuffer.duration / effectivePlaybackRate) * targetRate));
  const offline = new OfflineAudioContext(1, frameCount, targetRate);

  const source = offline.createBufferSource();
  source.buffer = workingBuffer;
  source.playbackRate.value = effectivePlaybackRate;

  const isPunch = preset === "reel-punch";

  const highpass = offline.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = cal.noiseReduce ? 92 : isPunch ? 75 : 65;
  highpass.Q.value = 0.7;

  // Identity-preserving subtle broadcast tilt (keeps formants and speaker vocal identity intact)
  const warmth = offline.createBiquadFilter();
  warmth.type = "peaking";
  warmth.frequency.value = isPunch ? 180 : 160;
  warmth.Q.value = 0.85;
  warmth.gain.value = isPunch ? 1.1 : 1.5;

  const mudCut = offline.createBiquadFilter();
  mudCut.type = "peaking";
  mudCut.frequency.value = isPunch ? 310 : 340;
  mudCut.Q.value = 1.1;
  mudCut.gain.value = isPunch ? -0.9 : -0.6;

  const clarity = offline.createBiquadFilter();
  clarity.type = "peaking";
  clarity.frequency.value = isPunch ? 3200 : 2500;
  clarity.Q.value = 1.0;
  clarity.gain.value = isPunch ? 1.6 : 0.8;

  // Subtle sibilance de-esser (~6.4 kHz) so added clarity never sounds harsh on Hindi/English 's/sh'
  const deEsser = offline.createBiquadFilter();
  deEsser.type = "peaking";
  deEsser.frequency.value = 6400;
  deEsser.Q.value = 1.8;
  deEsser.gain.value = isPunch ? -2.4 : -1.7;

  const air = offline.createBiquadFilter();
  air.type = "highshelf";
  air.frequency.value = isPunch ? 9500 : 8000;
  air.gain.value = isPunch ? 1.0 : -0.6;

  const noiseAirTrim = offline.createBiquadFilter();
  noiseAirTrim.type = "lowpass";
  noiseAirTrim.frequency.value = cal.noiseReduce ? Math.min(11500, targetRate * 0.45) : Math.min(18000, targetRate * 0.48);
  noiseAirTrim.Q.value = 0.65;

  // Stage 1: Transparent gentle leveler
  const leveler = offline.createDynamicsCompressor();
  leveler.threshold.value = isPunch ? -22 : -20;
  leveler.knee.value = 18;
  leveler.ratio.value = isPunch ? 2.0 : 1.6;
  leveler.attack.value = 0.018;
  leveler.release.value = 0.24;

  // Stage 2: Subtle transient polish without pumping or identity distortion
  const punchComp = offline.createDynamicsCompressor();
  punchComp.threshold.value = isPunch ? -16 : -17;
  punchComp.knee.value = 12;
  punchComp.ratio.value = isPunch ? 2.4 : 1.8;
  punchComp.attack.value = isPunch ? 0.006 : 0.014;
  punchComp.release.value = 0.14;

  source.connect(highpass);
  highpass.connect(warmth);
  warmth.connect(mudCut);
  mudCut.connect(clarity);
  clarity.connect(deEsser);
  deEsser.connect(air);
  air.connect(noiseAirTrim);
  noiseAirTrim.connect(leveler);
  leveler.connect(punchComp);
  punchComp.connect(offline.destination);

  source.start(0);
  const rendered = await offline.startRendering();

  const ch = rendered.getChannelData(0);
  applySafeLoudnessNormalization(ch, cal.lufsTarget || (isPunch ? -14 : -16));

  const wavBlob = encodeWavFromAudioBuffer(rendered);
  const dataUrl = await blobToDataUrl(wavBlob);

  return {
    dataUrl,
    durationSec: rendered.duration,
    nativeSampleRate,
    outputSampleRate: targetRate,
    isUpsampled: targetRate > nativeSampleRate,
  };
}

export interface RenderMixOptions {
  voiceGain: number;
  musicGain: number;
  duckingDb: number;
  musicFadeInSec: number;
  musicFadeOutSec: number;
  musicOffsetSec: number;
  loopMusic: boolean;
}

export async function renderCombinedMixWav(
  voiceBuffer: AudioBuffer | null,
  musicBuffer: AudioBuffer | null,
  options: RenderMixOptions
): Promise<{ blob: Blob; dataUrl: string; durationSec: number }> {
  if (!voiceBuffer && !musicBuffer) {
    throw new Error("Select at least one audio track to render.");
  }

  const sampleRate = voiceBuffer?.sampleRate || musicBuffer?.sampleRate || 44100;
  const voiceDuration = voiceBuffer ? voiceBuffer.duration : 0;
  const musicRawDuration = musicBuffer ? Math.max(0, musicBuffer.duration - options.musicOffsetSec) : 0;

  // Master duration: if voice exists, match voice duration (+1.5s tail if music is present); otherwise music duration
  const totalDuration = voiceBuffer
    ? Math.max(voiceDuration + (musicBuffer ? 1.5 : 0), 1)
    : Math.max(musicRawDuration, 1);

  const frameCount = Math.ceil(totalDuration * sampleRate);
  const offline = new OfflineAudioContext(2, frameCount, sampleRate);

  // Foreground Voice Track
  if (voiceBuffer) {
    const voiceSource = offline.createBufferSource();
    voiceSource.buffer = voiceBuffer;
    const voiceGainNode = offline.createGain();
    voiceGainNode.gain.setValueAtTime(options.voiceGain, 0);
    voiceSource.connect(voiceGainNode);
    voiceGainNode.connect(offline.destination);
    voiceSource.start(0);
  }

  // Background Music Track with Fade-In, Fade-Out, Looping, and Speech Auto-Ducking
  if (musicBuffer) {
    const musicSource = offline.createBufferSource();
    musicSource.buffer = musicBuffer;
    musicSource.loop = options.loopMusic;

    const musicGainNode = offline.createGain();
    const baseGain = options.musicGain;

    // Envelope automation
    const fadeIn = Math.min(options.musicFadeInSec, totalDuration * 0.4);
    const fadeOut = Math.min(options.musicFadeOutSec, totalDuration * 0.4);
    const fadeOutStart = Math.max(fadeIn, totalDuration - fadeOut);

    if (voiceBuffer && options.duckingDb < 0) {
      // Envelope-following speech auto-ducking in 50ms windows
      const windowSec = 0.05;
      const windowSamples = Math.floor(voiceBuffer.sampleRate * windowSec);
      const voiceData = voiceBuffer.getChannelData(0);
      const duckLinear = Math.pow(10, options.duckingDb / 20);
      const totalSteps = Math.ceil(totalDuration / windowSec);

      musicGainNode.gain.setValueAtTime(fadeIn > 0.05 ? 0.001 : baseGain, 0);

      for (let step = 0; step <= totalSteps; step++) {
        const t = Math.min(totalDuration, step * windowSec);
        // Compute voice RMS around time t
        const sampleStart = Math.floor(t * voiceBuffer.sampleRate);
        const sampleEnd = Math.min(voiceData.length, sampleStart + windowSamples);
        let rms = 0;
        if (sampleStart < voiceData.length && sampleEnd > sampleStart) {
          let sumSq = 0;
          for (let s = sampleStart; s < sampleEnd; s++) {
            sumSq += voiceData[s] * voiceData[s];
          }
          rms = Math.sqrt(sumSq / (sampleEnd - sampleStart));
        }

        const isSpeechActive = rms > 0.018;
        let target = baseGain * (isSpeechActive ? duckLinear : 1);

        if (fadeIn > 0.05 && t < fadeIn) {
          target *= t / fadeIn;
        }
        if (fadeOut > 0.05 && t > fadeOutStart) {
          target *= Math.max(0.001, (totalDuration - t) / fadeOut);
        }

        musicGainNode.gain.linearRampToValueAtTime(Math.max(0.0005, target), t);
      }
    } else {
      musicGainNode.gain.setValueAtTime(fadeIn > 0.05 ? 0.001 : baseGain, 0);
      if (fadeIn > 0.05) {
        musicGainNode.gain.linearRampToValueAtTime(baseGain, fadeIn);
      }
      if (fadeOut > 0.05) {
        musicGainNode.gain.setValueAtTime(baseGain, fadeOutStart);
        musicGainNode.gain.linearRampToValueAtTime(0.0005, totalDuration);
      }
    }

    musicSource.connect(musicGainNode);
    musicGainNode.connect(offline.destination);

    const safeOffset = Math.min(Math.max(0, options.musicOffsetSec), Math.max(0, musicBuffer.duration - 0.1));
    musicSource.start(0, safeOffset);
  }

  const renderedBuffer = await offline.startRendering();
  const wavBlob = encodeWavFromAudioBuffer(renderedBuffer);
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(wavBlob);
  });

  return {
    blob: wavBlob,
    dataUrl,
    durationSec: renderedBuffer.duration,
  };
}

export interface CompactAcousticStats {
  durationSec: number;
  rms: number;
  zcrHz: number;
  onsetRatePerSec: number;
  pauseRatio: number;
  openingEnergyRatio: number;
  estimatedPitchHz: number;
  pitchSpreadHz: number;
  estimatedGender: "Male" | "Female";
  spectralBrightness: "Warm/Deep" | "Balanced" | "Bright/Crisp";
}

function estimateVoicedPitchStats(
  samples: Float32Array,
  sampleRate: number,
  overallRms: number
): { medianHz: number; spreadHz: number } {
  const frameSize = Math.floor(sampleRate * 0.04); // 40ms frame
  const minLag = Math.floor(sampleRate / 320); // 320 Hz max pitch
  const maxLag = Math.floor(sampleRate / 75); // 75 Hz min pitch
  const pitches: number[] = [];
  const step = Math.floor(sampleRate * 0.08); // hop 80ms

  for (let start = 0; start + frameSize < samples.length && pitches.length < 48; start += step) {
    let energy = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = samples[start + i];
      energy += s * s;
    }
    const frameRms = Math.sqrt(energy / frameSize);
    if (frameRms < Math.max(0.015, overallRms * 0.45)) continue;

    let bestLag = 0;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let num = 0;
      let denA = 0;
      let denB = 0;
      const limit = frameSize - lag;
      for (let i = 0; i < limit; i++) {
        const a = samples[start + i];
        const b = samples[start + i + lag];
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
      const denom = Math.sqrt(denA * denB);
      const corr = denom > 0 ? num / denom : 0;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    if (bestCorr > 0.45 && bestLag > 0) {
      pitches.push(sampleRate / bestLag);
    }
  }

  if (pitches.length === 0) return { medianHz: 145, spreadHz: 24 };
  pitches.sort((a, b) => a - b);
  const medianHz = Math.round(pitches[Math.floor(pitches.length / 2)]);
  const p20 = pitches[Math.floor(pitches.length * 0.2)];
  const p80 = pitches[Math.floor(pitches.length * 0.8)];
  return { medianHz, spreadHz: Math.max(6, Math.round(p80 - p20)) };
}

export async function extractCompactWavForAnalysis(
  mediaDataUrl: string,
  maxSeconds = 28
): Promise<{
  base64: string;
  mimeType: string;
  acoustics: CompactAcousticStats;
} | null> {
  try {
    const decoded = await decodeAudioDataUrl(mediaDataUrl);
    const clipDuration = Math.min(decoded.duration, maxSeconds);
    if (clipDuration < 0.25) return null;

    const targetRate = 16000;
    const frameCount = Math.max(1, Math.floor(clipDuration * targetRate));
    const offline = new OfflineAudioContext(1, frameCount, targetRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0, 0, clipDuration);

    const rendered = await offline.startRendering();
    const samples = rendered.getChannelData(0);

    let sumSq = 0;
    let zeroCrossings = 0;
    let prev = samples[0] || 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      sumSq += s * s;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) {
        zeroCrossings++;
      }
      prev = s;
    }

    const rms = Math.sqrt(sumSq / samples.length);
    const zcrHz = zeroCrossings / (2 * clipDuration);

    // Measure 50ms windows for pauses, syllable bursts, and opening hook pressure
    const winSize = Math.floor(targetRate * 0.05);
    const numWins = Math.max(1, Math.floor(samples.length / winSize));
    let silentWins = 0;
    let speechTransitions = 0;
    let wasActive = false;
    let firstTwoSecSq = 0;
    const firstTwoSecSamples = Math.min(samples.length, targetRate * 2);

    for (let i = 0; i < firstTwoSecSamples; i++) {
      firstTwoSecSq += samples[i] * samples[i];
    }
    const openingRms = firstTwoSecSamples > 0 ? Math.sqrt(firstTwoSecSq / firstTwoSecSamples) : rms;

    for (let w = 0; w < numWins; w++) {
      const start = w * winSize;
      const end = Math.min(samples.length, start + winSize);
      let wSq = 0;
      for (let i = start; i < end; i++) {
        wSq += samples[i] * samples[i];
      }
      const wRms = Math.sqrt(wSq / Math.max(1, end - start));
      const active = wRms > Math.max(0.012, rms * 0.32);
      if (!active) silentWins++;
      if (active && !wasActive) speechTransitions++;
      wasActive = active;
    }

    const pauseRatio = silentWins / numWins;
    const onsetRatePerSec = speechTransitions / clipDuration;
    const openingEnergyRatio = rms > 0.001 ? openingRms / rms : 1;
    const pitchStats = estimateVoicedPitchStats(samples, targetRate, rms);
    const estimatedPitchHz = pitchStats.medianHz;
    const pitchSpreadHz = pitchStats.spreadHz;
    const estimatedGender: "Male" | "Female" = estimatedPitchHz >= 168 ? "Female" : "Male";
    const spectralBrightness: "Warm/Deep" | "Balanced" | "Bright/Crisp" =
      zcrHz > 1400 ? "Bright/Crisp" : zcrHz < 720 ? "Warm/Deep" : "Balanced";

    const wavBlob = encodeWavFromAudioBuffer(rendered);
    const wavDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(wavBlob);
    });
    const commaIdx = wavDataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? wavDataUrl.slice(commaIdx + 1) : "";
    if (!base64) return null;

    return {
      base64,
      mimeType: "audio/wav",
      acoustics: {
        durationSec: Number(decoded.duration.toFixed(2)),
        rms: Number(rms.toFixed(4)),
        zcrHz: Math.round(zcrHz),
        onsetRatePerSec: Number(onsetRatePerSec.toFixed(2)),
        pauseRatio: Number(pauseRatio.toFixed(2)),
        openingEnergyRatio: Number(openingEnergyRatio.toFixed(2)),
        estimatedPitchHz,
        pitchSpreadHz,
        estimatedGender,
        spectralBrightness,
      },
    };
  } catch {
    return null;
  }
}
