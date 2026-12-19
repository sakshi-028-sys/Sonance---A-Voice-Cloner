import type { AcousticEvaluationReport } from "../types/studio";
import { decodeAudioDataUrl, encodeWavFromAudioBuffer } from "./audioMixer";

export interface ReferenceAudioAnalysis {
  durationSec: number;
  speechDurationSec: number;
  sampleRate: number;
  channels: number;
  snrDb: number;
  clippingRatio: number;
  clippedSampleCount: number;
  silenceTrimStartSec: number;
  silenceTrimEndSec: number;
  estimatedPitchHz: number;
  pitchSpreadHz: number;
  multiSpeakerWarning: boolean;
  musicRiskWarning: boolean;
  qualityStatus: "good" | "warning" | "insufficient";
  qualityWarnings: string[];
  vadActiveSegments: Array<{ startSec: number; endSec: number }>;
}

export interface PreprocessOptions {
  trimStartSec?: number;
  trimEndSec?: number;
  trimSilence?: boolean;
  noiseReduction?: boolean;
  targetSampleRate?: 24000 | 48000;
}

export interface PreprocessedReferenceResult {
  wavDataUrl: string;
  wavBase64: string;
  durationSec: number;
  speechDurationSec: number;
  sampleRate: number;
  analysis: ReferenceAudioAnalysis;
}

function computeFrameRms(samples: Float32Array, start: number, end: number): number {
  let sumSq = 0;
  const len = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / len);
}

function estimateFramePitch(
  samples: Float32Array,
  start: number,
  frameSize: number,
  sampleRate: number
): number | null {
  const minLag = Math.max(20, Math.floor(sampleRate / 340));
  const maxLag = Math.min(frameSize - 2, Math.floor(sampleRate / 70));
  if (maxLag <= minLag) return null;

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
  if (bestCorr > 0.48 && bestLag > 0) {
    return sampleRate / bestLag;
  }
  return null;
}

export async function analyzeReferenceAudio(
  mediaDataUrl: string
): Promise<{ buffer: AudioBuffer; analysis: ReferenceAudioAnalysis }> {
  const buffer = await decodeAudioDataUrl(mediaDataUrl);
  if (buffer.length === 0 || buffer.duration <= 0) {
    throw new Error("Reference audio is empty or unreadable.");
  }

  const sampleRate = buffer.sampleRate || 44100;
  const channels = buffer.numberOfChannels || 1;
  const left = buffer.getChannelData(0);
  const right = channels > 1 ? buffer.getChannelData(1) : null;
  const mono = new Float32Array(left.length);
  let clippedCount = 0;

  for (let i = 0; i < left.length; i++) {
    const val = right ? (left[i] + right[i]) * 0.5 : left[i];
    mono[i] = val;
    if (Math.abs(val) >= 0.992) {
      clippedCount++;
    }
  }

  const clippingRatio = mono.length > 0 ? clippedCount / mono.length : 0;

  // Frame-by-frame energy for VAD + SNR estimation (30ms windows)
  const frameLen = Math.max(128, Math.floor(sampleRate * 0.03));
  const frameRmsList: number[] = [];
  for (let start = 0; start < mono.length; start += frameLen) {
    const end = Math.min(mono.length, start + frameLen);
    frameRmsList.push(computeFrameRms(mono, start, end));
  }

  const sortedRms = [...frameRmsList].sort((a, b) => a - b);
  const noiseFloor = Math.max(
    1e-5,
    sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.15))] || 1e-4
  );
  const peakRms =
    sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.92))] || 0.05;
  const vadThreshold = Math.max(0.014, noiseFloor * 2.8, peakRms * 0.18);

  const activeFlags = frameRmsList.map((r) => r >= vadThreshold);
  const frameDur = frameLen / sampleRate;
  const activeFrames = activeFlags.filter(Boolean).length;
  const speechDurationSec = Number((activeFrames * frameDur).toFixed(2));

  // Build VAD segments
  const vadActiveSegments: Array<{ startSec: number; endSec: number }> = [];
  let segStart: number | null = null;
  for (let i = 0; i < activeFlags.length; i++) {
    if (activeFlags[i] && segStart === null) {
      segStart = i * frameDur;
    } else if (!activeFlags[i] && segStart !== null) {
      vadActiveSegments.push({
        startSec: Number(segStart.toFixed(2)),
        endSec: Number((i * frameDur).toFixed(2)),
      });
      segStart = null;
    }
  }
  if (segStart !== null) {
    vadActiveSegments.push({
      startSec: Number(segStart.toFixed(2)),
      endSec: Number(buffer.duration.toFixed(2)),
    });
  }

  const firstActiveIdx = activeFlags.findIndex(Boolean);
  let lastActiveIdx = activeFlags.length - 1;
  while (lastActiveIdx > 0 && !activeFlags[lastActiveIdx]) lastActiveIdx--;

  const silenceTrimStartSec =
    firstActiveIdx >= 0 ? Math.max(0, Number((firstActiveIdx * frameDur - 0.08).toFixed(2))) : 0;
  const silenceTrimEndSec =
    firstActiveIdx >= 0
      ? Math.min(buffer.duration, Number(((lastActiveIdx + 1) * frameDur + 0.12).toFixed(2)))
      : Number(buffer.duration.toFixed(2));

  // Signal-to-Noise Ratio from speech active RMS vs noiseFloor
  const speechRmsVals = frameRmsList.filter((_, idx) => activeFlags[idx]);
  const meanSpeechRms =
    speechRmsVals.length > 0
      ? speechRmsVals.reduce((a, b) => a + b, 0) / speechRmsVals.length
      : peakRms;
  const snrDb = Number(
    Math.min(55, Math.max(0, 20 * Math.log10(Math.max(1e-4, meanSpeechRms) / noiseFloor))).toFixed(1)
  );

  // Pitch spread & multi-speaker risk heuristic (bimodal pitch jumps + energy gaps)
  const pitchSamples: number[] = [];
  const pitchWin = Math.floor(sampleRate * 0.04);
  for (let i = 0; i < frameRmsList.length && pitchSamples.length < 70; i += 3) {
    if (!activeFlags[i]) continue;
    const sampleIdx = i * frameLen;
    if (sampleIdx + pitchWin >= mono.length) break;
    const f0 = estimateFramePitch(mono, sampleIdx, pitchWin, sampleRate);
    if (f0 !== null) pitchSamples.push(f0);
  }
  pitchSamples.sort((a, b) => a - b);
  const estimatedPitchHz =
    pitchSamples.length > 0 ? Math.round(pitchSamples[Math.floor(pitchSamples.length / 2)]) : 150;
  const p10 = pitchSamples.length > 4 ? pitchSamples[Math.floor(pitchSamples.length * 0.1)] : estimatedPitchHz;
  const p90 = pitchSamples.length > 4 ? pitchSamples[Math.floor(pitchSamples.length * 0.9)] : estimatedPitchHz;
  const pitchSpreadHz = Math.round(Math.max(0, p90 - p10));

  // Music / sustained bed risk: high floor energy + continuous frames without micro-pauses
  const voicedRatio = frameRmsList.length > 0 ? activeFrames / frameRmsList.length : 0;
  const musicRiskWarning = (voicedRatio > 0.92 && noiseFloor > 0.028) || snrDb < 11;
  const multiSpeakerWarning = pitchSpreadHz >= 85 && pitchSamples.length >= 12;

  const qualityWarnings: string[] = [];
  if (speechDurationSec < 1.5) {
    qualityWarnings.push(
      `Insufficient clear speech (${speechDurationSec.toFixed(1)}s detected). At least 1.5s–6s of clean spoken voice is required.`
    );
  } else if (speechDurationSec < 3.0) {
    qualityWarnings.push(
      `Short speech sample (${speechDurationSec.toFixed(1)}s). Using 5–15 seconds of clean speech typically yields stronger speaker identity stability.`
    );
  }
  if (clippingRatio > 0.015) {
    qualityWarnings.push(
      `Audio clipping detected (${(clippingRatio * 100).toFixed(1)}% samples near 0 dBFS). This can degrade voice cloning timbre.`
    );
  }
  if (snrDb < 14) {
    qualityWarnings.push(
      `Low estimated SNR (${snrDb.toFixed(1)} dB). Background noise or room echo may carry into generated speech; try enabling Noise Reduction.`
    );
  }
  if (musicRiskWarning) {
    qualityWarnings.push(
      "Continuous background energy detected (possible music bed or heavy ambient sound). Use vocal-only audio or trim to clean speech segments."
    );
  }
  if (multiSpeakerWarning) {
    qualityWarnings.push(
      `Wide pitch variance (${pitchSpreadHz} Hz spread) detected — possible multiple speakers. Trim the waveform to isolate a single speaker.`
    );
  }

  const qualityStatus: ReferenceAudioAnalysis["qualityStatus"] =
    speechDurationSec < 1.5
      ? "insufficient"
      : qualityWarnings.length > 0
        ? "warning"
        : "good";

  return {
    buffer,
    analysis: {
      durationSec: Number(buffer.duration.toFixed(2)),
      speechDurationSec,
      sampleRate,
      channels,
      snrDb,
      clippingRatio: Number(clippingRatio.toFixed(4)),
      clippedSampleCount: clippedCount,
      silenceTrimStartSec,
      silenceTrimEndSec,
      estimatedPitchHz,
      pitchSpreadHz,
      multiSpeakerWarning,
      musicRiskWarning,
      qualityStatus,
      qualityWarnings,
      vadActiveSegments,
    },
  };
}

export async function preprocessReferenceAudio(
  mediaDataUrl: string,
  options: PreprocessOptions = {}
): Promise<PreprocessedReferenceResult> {
  const { buffer, analysis } = await analyzeReferenceAudio(mediaDataUrl);
  const targetSampleRate = options.targetSampleRate || 24000;

  let startSec = typeof options.trimStartSec === "number" ? Math.max(0, options.trimStartSec) : 0;
  let endSec =
    typeof options.trimEndSec === "number" && options.trimEndSec > startSec
      ? Math.min(buffer.duration, options.trimEndSec)
      : buffer.duration;

  if (options.trimSilence && typeof options.trimStartSec !== "number") {
    startSec = analysis.silenceTrimStartSec;
  }
  if (options.trimSilence && typeof options.trimEndSec !== "number") {
    endSec = Math.max(startSec + 0.5, analysis.silenceTrimEndSec);
  }

  const clipDur = Math.max(0.2, endSec - startSec);
  const frameCount = Math.max(1, Math.ceil(clipDur * targetSampleRate));
  const offline = new OfflineAudioContext(1, frameCount, targetSampleRate);

  const src = offline.createBufferSource();
  src.buffer = buffer;

  if (options.noiseReduction) {
    // Remove sub-band rumble (<90 Hz) and ultrasonic harshness (>11 kHz) without distorting voice formants
    const hp = offline.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 90;
    hp.Q.value = 0.7;

    const lp = offline.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = Math.min(10800, targetSampleRate * 0.45);
    lp.Q.value = 0.7;

    src.connect(hp);
    hp.connect(lp);
    lp.connect(offline.destination);
  } else {
    src.connect(offline.destination);
  }

  src.start(0, startSec, clipDur);
  const rendered = await offline.startRendering();

  // Soft edge taper (10ms) + peak headroom normalization (-1 dBFS peak so downstream models never clip)
  const ch = rendered.getChannelData(0);
  const fadeSamples = Math.min(Math.floor(ch.length / 8), Math.floor(targetSampleRate * 0.01));
  for (let i = 0; i < fadeSamples; i++) {
    const w = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
    ch[i] *= w;
    ch[ch.length - 1 - i] *= w;
  }

  let peak = 0;
  for (let i = 0; i < ch.length; i++) {
    const a = Math.abs(ch[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.002) {
    const gain = Math.min(3.0, 0.89 / peak);
    for (let i = 0; i < ch.length; i++) {
      ch[i] = Math.max(-0.95, Math.min(0.95, ch[i] * gain));
    }
  }

  const wavBlob = encodeWavFromAudioBuffer(rendered);
  const wavDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not encode WAV."));
    reader.readAsDataURL(wavBlob);
  });

  const commaIdx = wavDataUrl.indexOf(",");
  const wavBase64 = commaIdx >= 0 ? wavDataUrl.slice(commaIdx + 1) : "";
  const reAnalyzed = await analyzeReferenceAudio(wavDataUrl);

  return {
    wavDataUrl,
    wavBase64,
    durationSec: Number(rendered.duration.toFixed(2)),
    speechDurationSec: reAnalyzed.analysis.speechDurationSec,
    sampleRate: targetSampleRate,
    analysis: reAnalyzed.analysis,
  };
}

export async function mergeMultiReferenceClips(
  clipDataUrls: string[],
  options: PreprocessOptions = {}
): Promise<PreprocessedReferenceResult> {
  const valid = clipDataUrls.filter(Boolean).slice(0, 3);
  if (valid.length === 0) {
    throw new Error("Provide at least one reference clip.");
  }
  if (valid.length === 1) {
    return preprocessReferenceAudio(valid[0], options);
  }

  const targetSampleRate = options.targetSampleRate || 24000;
  const maxEachSec = Math.max(4, Math.floor(14 / valid.length));
  const processed = await Promise.all(
    valid.map((clip) =>
      preprocessReferenceAudio(clip, {
        ...options,
        trimStartSec: undefined,
        trimEndSec: undefined,
        trimSilence: true,
        targetSampleRate,
      })
    )
  );

  const decodedBuffers = await Promise.all(
    processed.map((p) => decodeAudioDataUrl(p.wavDataUrl))
  );

  const maxSamplesPerClip = Math.floor(maxEachSec * targetSampleRate);
  const pauseSamples = Math.floor(0.18 * targetSampleRate);
  const segments: Float32Array[] = decodedBuffers.map((buf) => {
    const ch = buf.getChannelData(0);
    return ch.length > maxSamplesPerClip ? ch.slice(0, maxSamplesPerClip) : ch;
  });

  const totalLen =
    segments.reduce((acc, s) => acc + s.length, 0) + pauseSamples * (segments.length - 1);
  const combinedBuf = new AudioBuffer({
    length: Math.max(1, totalLen),
    numberOfChannels: 1,
    sampleRate: targetSampleRate,
  });
  const out = combinedBuf.getChannelData(0);
  let cursor = 0;
  for (let i = 0; i < segments.length; i++) {
    out.set(segments[i], cursor);
    cursor += segments[i].length;
    if (i < segments.length - 1) cursor += pauseSamples;
  }

  const wavBlob = encodeWavFromAudioBuffer(combinedBuf);
  const wavDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not encode merged reference WAV."));
    reader.readAsDataURL(wavBlob);
  });

  const commaIdx = wavDataUrl.indexOf(",");
  const wavBase64 = commaIdx >= 0 ? wavDataUrl.slice(commaIdx + 1) : "";
  const reAnalyzed = await analyzeReferenceAudio(wavDataUrl);

  const pitches = processed.map((p) => p.analysis.estimatedPitchHz);
  const pitchDiff = Math.max(...pitches) - Math.min(...pitches);
  if (pitchDiff > 38) {
    reAnalyzed.analysis.multiSpeakerWarning = true;
    reAnalyzed.analysis.qualityWarnings = [
      `Merged reference clips have divergent pitch (${pitches.join(" Hz vs ")} Hz). Ensure both clips belong to the exact same speaker.`,
      ...reAnalyzed.analysis.qualityWarnings,
    ];
    if (reAnalyzed.analysis.qualityStatus === "good") {
      reAnalyzed.analysis.qualityStatus = "warning";
    }
  }

  return {
    wavDataUrl,
    wavBase64,
    durationSec: Number(combinedBuf.duration.toFixed(2)),
    speechDurationSec: reAnalyzed.analysis.speechDurationSec,
    sampleRate: targetSampleRate,
    analysis: reAnalyzed.analysis,
  };
}

function extractSimpleSpectralProfile(samples: Float32Array, sampleRate: number): {
  bandEnergies: number[];
  rms: number;
  onsetRate: number;
  f0Hz: number;
  snrDb: number;
  clippingRatio: number;
} {
  // 8-band zero-crossing + band-energy approximation & pitch stats for honest acoustic comparison
  const winSize = Math.max(256, Math.floor(sampleRate * 0.04));
  const numBands = 8;
  const bandSums = new Array<number>(numBands).fill(0);
  const frameRms: number[] = [];
  const pitches: number[] = [];
  let sumSq = 0;
  let clipped = 0;

  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
    if (Math.abs(samples[i]) >= 0.992) clipped++;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));

  for (let start = 0; start + winSize < samples.length; start += winSize) {
    const r = computeFrameRms(samples, start, start + winSize);
    frameRms.push(r);
    if (r > Math.max(0.015, rms * 0.35)) {
      // Discrete DFT probes across speech bands (125Hz..4kHz)
      for (let b = 0; b < numBands; b++) {
        const freq = 140 * Math.pow(1.52, b);
        const omega = (2 * Math.PI * freq) / sampleRate;
        let re = 0;
        let im = 0;
        const probeN = Math.min(256, winSize);
        for (let k = 0; k < probeN; k++) {
          const s = samples[start + k];
          re += s * Math.cos(omega * k);
          im -= s * Math.sin(omega * k);
        }
        bandSums[b] += Math.sqrt(re * re + im * im) / probeN;
      }
      if (pitches.length < 40) {
        const f0 = estimateFramePitch(samples, start, winSize, sampleRate);
        if (f0 !== null) pitches.push(f0);
      }
    }
  }

  const bandNorm = Math.sqrt(bandSums.reduce((acc, v) => acc + v * v, 0)) || 1;
  const bandEnergies = bandSums.map((v) => v / bandNorm);

  let transitions = 0;
  let active = false;
  for (const r of frameRms) {
    const nowActive = r > Math.max(0.014, rms * 0.32);
    if (nowActive && !active) transitions++;
    active = nowActive;
  }
  const dur = samples.length / Math.max(1, sampleRate);
  const onsetRate = transitions / Math.max(0.2, dur);

  pitches.sort((a, b) => a - b);
  const f0Hz = pitches.length > 0 ? Math.round(pitches[Math.floor(pitches.length / 2)]) : 145;

  const sortedRms = [...frameRms].sort((a, b) => a - b);
  const noiseFloor = Math.max(1e-4, sortedRms[Math.floor(sortedRms.length * 0.12)] || 1e-4);
  const snrDb = Number(Math.min(55, Math.max(0, 20 * Math.log10(Math.max(1e-4, rms) / noiseFloor))).toFixed(1));

  return {
    bandEnergies,
    rms,
    onsetRate,
    f0Hz,
    snrDb,
    clippingRatio: clipped / Math.max(1, samples.length),
  };
}

export async function compareAudioAcoustics(
  referenceDataUrl: string,
  generatedDataUrl: string
): Promise<AcousticEvaluationReport> {
  const [refBuf, genBuf] = await Promise.all([
    decodeAudioDataUrl(referenceDataUrl),
    decodeAudioDataUrl(generatedDataUrl),
  ]);

  const refStats = extractSimpleSpectralProfile(refBuf.getChannelData(0), refBuf.sampleRate);
  const genStats = extractSimpleSpectralProfile(genBuf.getChannelData(0), genBuf.sampleRate);

  let dot = 0;
  for (let i = 0; i < refStats.bandEnergies.length; i++) {
    dot += refStats.bandEnergies[i] * genStats.bandEnergies[i];
  }
  const timbreSpectralScore = Math.round(Math.min(99, Math.max(10, dot * 100)));

  const pitchRatio = Math.max(refStats.f0Hz, genStats.f0Hz) / Math.max(40, Math.min(refStats.f0Hz, genStats.f0Hz));
  const semitoneDiff = 12 * Math.log2(pitchRatio);
  const pitchMatchScore = Math.round(Math.max(15, Math.min(99, 100 - semitoneDiff * 7.5)));

  const onsetDiff = Math.abs(refStats.onsetRate - genStats.onsetRate);
  const rhythmCadenceScore = Math.round(Math.max(20, Math.min(99, 100 - onsetDiff * 14)));

  const clipPenalty = genStats.clippingRatio * 400;
  const snrScore = Math.min(100, Math.max(30, (genStats.snrDb / 35) * 100));
  const audioQualityScore = Math.round(Math.max(10, Math.min(99, snrScore - clipPenalty)));

  return {
    evaluatedAt: Date.now(),
    referenceDurationSec: Number(refBuf.duration.toFixed(2)),
    generatedDurationSec: Number(genBuf.duration.toFixed(2)),
    timbreSpectralScore,
    pitchMatchScore,
    rhythmCadenceScore,
    audioQualityScore,
    f0RefHz: refStats.f0Hz,
    f0GenHz: genStats.f0Hz,
    snrGenDb: genStats.snrDb,
    clippingRatioGen: Number(genStats.clippingRatio.toFixed(4)),
    methodSummary:
      "8-band speech DFT envelope cosine similarity + autocorrelation F0 distance + RMS onset cadence + SNR/clipping telemetry.",
    disclaimer:
      "Measured acoustic comparison between actual reference & generated audio pairs. Spectral/F0 proximity is NOT biometric proof or percentage certainty of identical human voice.",
  };
}
