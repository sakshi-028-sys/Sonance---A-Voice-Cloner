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
  preset: "studio-pure" | "reel-punch" | "warm-friendly" | "raw",
  rateOrCalibration: number | VoiceCloneCalibration = 1.0
): Promise<{ dataUrl: string; durationSec: number }> {
  const inputBuffer = await decodeAudioDataUrl(audioDataUrl);
  if (inputBuffer.length === 0 || inputBuffer.duration <= 0) {
    throw new Error("Decoded audio is empty.");
  }

  const cal: VoiceCloneCalibration =
    typeof rateOrCalibration === "number"
      ? { rateCalibration: rateOrCalibration }
      : rateOrCalibration || {};
  const safeRate = Math.min(1.12, Math.max(0.9, cal.rateCalibration || 1.0));
  const safePitchSemitones = Math.min(3.0, Math.max(-3.0, cal.pitchSemitones || 0));
  const pitchFactor = Math.abs(safePitchSemitones) >= 0.12 ? Math.pow(2, safePitchSemitones / 12) : 1.0;

  let workingBuffer: AudioBuffer = inputBuffer;
  if (preset !== "raw" && pitchFactor !== 1.0) {
    const stretchedMono = olaStretchMono(inputBuffer.getChannelData(0), inputBuffer.sampleRate, pitchFactor);
    const stretchBuf = new AudioBuffer({
      length: stretchedMono.length,
      numberOfChannels: 1,
      sampleRate: inputBuffer.sampleRate,
    });
    stretchBuf.getChannelData(0).set(stretchedMono);
    workingBuffer = stretchBuf;
  }

  const effectivePlaybackRate = safeRate * (preset !== "raw" ? pitchFactor : 1.0);

  // Raw preset: keep genuinely unprocessed audio (zero EQ, compression, or saturation)
  if (preset === "raw") {
    if (Math.abs(safeRate - 1.0) < 0.005) {
      return { dataUrl: audioDataUrl, durationSec: inputBuffer.duration };
    }
    const rawRate = inputBuffer.sampleRate || 24000;
    const rawFrames = Math.max(1, Math.ceil((inputBuffer.duration / safeRate) * rawRate));
    const rawOffline = new OfflineAudioContext(1, rawFrames, rawRate);
    const rawSrc = rawOffline.createBufferSource();
    rawSrc.buffer = inputBuffer;
    rawSrc.playbackRate.value = safeRate;
    rawSrc.connect(rawOffline.destination);
    rawSrc.start(0);
    const rawRendered = await rawOffline.startRendering();
    const rawBlob = encodeWavFromAudioBuffer(rawRendered);
    return {
      dataUrl: await blobToDataUrl(rawBlob),
      durationSec: rawRendered.duration,
    };
  }

  // Studio Pure: Google AI Studio native quality (zero compression/clipping, 35Hz DC filter + optional clone timbre shelf)
  if (preset === "studio-pure") {
    const pureRate = 48000;
    const pureFrames = Math.max(1, Math.ceil((workingBuffer.duration / effectivePlaybackRate) * pureRate));
    const pureOffline = new OfflineAudioContext(1, pureFrames, pureRate);
    const pureSrc = pureOffline.createBufferSource();
    pureSrc.buffer = workingBuffer;
    pureSrc.playbackRate.value = effectivePlaybackRate;

    const subFilter = pureOffline.createBiquadFilter();
    subFilter.type = "highpass";
    subFilter.frequency.value = 35;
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
    const ch = pureRendered.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.001) {
      const gain = Math.min(1.35, 0.89 / peak);
      for (let i = 0; i < ch.length; i++) {
        ch[i] = Math.max(-0.96, Math.min(0.96, ch[i] * gain));
      }
    }
    const pureBlob = encodeWavFromAudioBuffer(pureRendered);
    return {
      dataUrl: await blobToDataUrl(pureBlob),
      durationSec: pureRendered.duration,
    };
  }

  // Upsample mastering chain to 48 kHz for crisp high-frequency EQ & dynamics
  const targetRate = 48000;
  const frameCount = Math.max(1, Math.ceil((workingBuffer.duration / effectivePlaybackRate) * targetRate));
  const offline = new OfflineAudioContext(1, frameCount, targetRate);

  const source = offline.createBufferSource();
  source.buffer = workingBuffer;
  source.playbackRate.value = effectivePlaybackRate;

  const isPunch = preset === "reel-punch";

  const highpass = offline.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = isPunch ? 82 : 68;
  highpass.Q.value = 0.7;

  const warmth = offline.createBiquadFilter();
  warmth.type = "peaking";
  warmth.frequency.value = isPunch ? 185 : 155;
  warmth.Q.value = 0.85;
  warmth.gain.value = isPunch ? 2.4 : 4.2;

  const mudCut = offline.createBiquadFilter();
  mudCut.type = "peaking";
  mudCut.frequency.value = isPunch ? 300 : 340;
  mudCut.Q.value = 1.2;
  mudCut.gain.value = isPunch ? -2.0 : -1.2;

  const clarity = offline.createBiquadFilter();
  clarity.type = "peaking";
  clarity.frequency.value = isPunch ? 3300 : 2400;
  clarity.Q.value = 1.05;
  clarity.gain.value = isPunch ? 4.4 : 1.6;

  const air = offline.createBiquadFilter();
  air.type = "highshelf";
  air.frequency.value = isPunch ? 10000 : 7500;
  air.gain.value = isPunch ? 3.0 : -1.5;

  // Stage 1: Vocal Leveler — keeps ending syllables & punchlines open and consistent
  const leveler = offline.createDynamicsCompressor();
  leveler.threshold.value = isPunch ? -24 : -19;
  leveler.knee.value = isPunch ? 16 : 22;
  leveler.ratio.value = isPunch ? 2.6 : 1.9;
  leveler.attack.value = isPunch ? 0.014 : 0.025;
  leveler.release.value = isPunch ? 0.22 : 0.28;

  // Stage 2: Transient Punch Compressor (stronger on Reel Punch, gentle broadcast glue on Warm Friendly)
  const punchComp = offline.createDynamicsCompressor();
  punchComp.threshold.value = isPunch ? -14 : -16;
  punchComp.knee.value = isPunch ? 8 : 14;
  punchComp.ratio.value = isPunch ? 4.2 : 2.4;
  punchComp.attack.value = isPunch ? 0.003 : 0.012;
  punchComp.release.value = isPunch ? 0.085 : 0.16;

  source.connect(highpass);
  highpass.connect(warmth);
  warmth.connect(mudCut);
  mudCut.connect(clarity);
  clarity.connect(air);
  air.connect(leveler);
  leveler.connect(punchComp);
  punchComp.connect(offline.destination);

  source.start(0);
  const rendered = await offline.startRendering();

  // Trim excessive leading silence (> 60ms) so Opening Hook hits immediately on frame 1
  const rawChannel = rendered.getChannelData(0);
  const sr = rendered.sampleRate;
  let firstSpeechIdx = 0;
  for (let i = 0; i < rawChannel.length; i++) {
    if (Math.abs(rawChannel[i]) > 0.012) {
      firstSpeechIdx = Math.max(0, i - Math.floor(sr * 0.035));
      break;
    }
  }
  const trimmedLen = Math.max(1, rawChannel.length - firstSpeechIdx);
  let outBuffer: AudioBuffer = rendered;
  if (firstSpeechIdx > Math.floor(sr * 0.06)) {
    const trimmed = new AudioBuffer({ length: trimmedLen, numberOfChannels: 1, sampleRate: sr });
    const dst = trimmed.getChannelData(0);
    dst.set(rawChannel.subarray(firstSpeechIdx));
    outBuffer = trimmed;
  }

  const ch = outBuffer.getChannelData(0);

  // Windowed RMS Vocal Pressure Rider (45ms windows) for "reel-punch":
  // Keeps opening hook & ending punchline tail at full open volume without lifting silent pauses
  if (isPunch) {
    const winSamples = Math.max(1, Math.floor(sr * 0.045));
    const numWin = Math.ceil(ch.length / winSamples);
    const winRms = new Float32Array(numWin);
    let activeSum = 0;
    let activeCount = 0;

    for (let w = 0; w < numWin; w++) {
      const start = w * winSamples;
      const end = Math.min(ch.length, start + winSamples);
      let sq = 0;
      for (let i = start; i < end; i++) {
        sq += ch[i] * ch[i];
      }
      const rms = Math.sqrt(sq / Math.max(1, end - start));
      winRms[w] = rms;
      if (rms > 0.025) {
        activeSum += rms;
        activeCount++;
      }
    }

    const targetRms = activeCount > 0 ? activeSum / activeCount : 0.14;
    const winGain = new Float32Array(numWin);
    for (let w = 0; w < numWin; w++) {
      const rms = winRms[w];
      if (rms <= 0.015) {
        winGain[w] = 1.0;
      } else {
        const desired = Math.min(1.48, Math.max(0.86, targetRms / rms));
        winGain[w] = 1.0 + (desired - 1.0) * 0.65;
      }
    }

    for (let i = 0; i < ch.length; i++) {
      const wFloat = i / winSamples;
      const w0 = Math.min(numWin - 1, Math.floor(wFloat));
      const w1 = Math.min(numWin - 1, w0 + 1);
      const frac = wFloat - w0;
      const g = winGain[w0] * (1 - frac) + winGain[w1] * frac;
      ch[i] *= g;
    }
  }

  // Gentle saturation/soft-clip (Reel Punch) or clean broadcast peak normalize (Warm Friendly)
  let peak = 0;
  for (let i = 0; i < ch.length; i++) {
    const abs = Math.abs(ch[i]);
    if (abs > peak) peak = abs;
  }
  const makeupGain = isPunch ? 1.18 : 1.0;
  const targetPeak = isPunch ? 0.95 : 0.86;
  if (peak > 0.001) {
    const baseGain = (targetPeak / peak) * makeupGain;
    for (let i = 0; i < ch.length; i++) {
      const x = ch[i] * baseGain;
      ch[i] = isPunch
        ? Math.abs(x) > 0.88
          ? Math.sign(x) * (0.88 + 0.075 * Math.tanh((Math.abs(x) - 0.88) / 0.15))
          : x
        : Math.max(-0.92, Math.min(0.92, x));
    }
  }

  const wavBlob = encodeWavFromAudioBuffer(outBuffer);
  const dataUrl = await blobToDataUrl(wavBlob);

  return { dataUrl, durationSec: outBuffer.duration };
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
