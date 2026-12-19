import { encodeWavFromAudioBuffer } from "./audioMixer";

export type LocalSynthStyle =
  | "reel-groove"
  | "podcast-rhodes"
  | "creator-energy"
  | "cinematic-tension"
  | "acoustic-ambient";

export type InstrumentTexture =
  | "rhodes"
  | "piano"
  | "cinematic-strings"
  | "electronic-pluck";

export type GrooveIntensity = "chill" | "balanced" | "punchy";

export interface LocalSynthOptions {
  style: LocalSynthStyle;
  bpm: number;
  durationSec: number;
  instrumentTexture?: InstrumentTexture;
  intensity?: GrooveIntensity;
  promptHint?: string;
}

export const LOCAL_SYNTH_PRESETS: Array<{
  id: LocalSynthStyle;
  label: string;
  description: string;
  defaultBpm: number;
  defaultTexture: InstrumentTexture;
}> = [
  {
    id: "reel-groove",
    label: "Hinglish Reel Groove",
    description: "Warm Rhodes chords, crisp hi-hat swing & deep sub groove carved for voiceovers",
    defaultBpm: 96,
    defaultTexture: "rhodes",
  },
  {
    id: "podcast-rhodes",
    label: "Podcast Warm Rhodes",
    description: "Intimate electric piano progression with gentle lo-fi pulse",
    defaultBpm: 84,
    defaultTexture: "rhodes",
  },
  {
    id: "creator-energy",
    label: "Upbeat Creator Pulse",
    description: "Punchy kick, syncopated bassline & bright pluck arpeggios for fast hooks",
    defaultBpm: 118,
    defaultTexture: "electronic-pluck",
  },
  {
    id: "cinematic-tension",
    label: "Cinematic Reveal Pad",
    description: "Deep evolving bass drone, filtered rhythmic pulse & dramatic risers",
    defaultBpm: 90,
    defaultTexture: "cinematic-strings",
  },
  {
    id: "acoustic-ambient",
    label: "Morning Ambient Drift",
    description: "Airy harmonic pads & soft pentatonic plucks with spacious midrange",
    defaultBpm: 76,
    defaultTexture: "piano",
  },
];

function inferSynthStyleFromPrompt(prompt: string): LocalSynthStyle {
  const lower = prompt.toLowerCase();
  if (lower.includes("cinematic") || lower.includes("tension") || lower.includes("trailer") || lower.includes("dramatic")) {
    return "cinematic-tension";
  }
  if (lower.includes("upbeat") || lower.includes("energetic") || lower.includes("fast") || lower.includes("funk") || lower.includes("tech")) {
    return "creator-energy";
  }
  if (lower.includes("ambient") || lower.includes("morning") || lower.includes("acoustic") || lower.includes("calm")) {
    return "acoustic-ambient";
  }
  if (lower.includes("podcast") || lower.includes("interview") || lower.includes("rhodes")) {
    return "podcast-rhodes";
  }
  return "reel-groove";
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function createNoiseBuffer(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    ch[i] = Math.random() * 2 - 1;
  }
  return buf;
}

export function pickStyleFromPrompt(prompt: string): LocalSynthStyle {
  return inferSynthStyleFromPrompt(prompt);
}

export function suggestBgMusicPromptOffline(
  scriptText: string,
  styleHint?: string
): { prompt: string; bpm: number; style: LocalSynthStyle } {
  const combined = `${scriptText || ""} ${styleHint || ""}`.toLowerCase();
  let style: LocalSynthStyle = "reel-groove";
  let bpm = 96;
  let prompt =
    "Warm Rhodes electric piano chords, crisp subtle hi-hat groove, deep soft bass pocket carved for Hinglish and English voiceover";

  if (
    /mystery|secret|dark|drama|reveal|shock|story|history|crime|truth|twist|fear|intense|trailer/.test(
      combined
    )
  ) {
    style = "cinematic-tension";
    bpm = 90;
    prompt =
      "Cinematic evolving tension pad with warm bowed strings, deep pulse, and wide midrange carved for dramatic narration";
  } else if (
    /tech|money|finance|startup|code|ai|app|sale|growth|fast|energy|hook|viral|boost|hack|profit|business/.test(
      combined
    )
  ) {
    style = "creator-energy";
    bpm = 116;
    prompt =
      "Upbeat creator pulse with punchy kick, syncopated warm bassline, and crisp pluck arpeggios tailored for fast explainer reels";
  } else if (
    /calm|peace|morning|meditat|mind|sleep|nature|soft|poetry|shayari|emotional|love|ambient|gentle|acoustic/.test(
      combined
    )
  ) {
    style = "acoustic-ambient";
    bpm = 76;
    prompt =
      "Gentle acoustic ambient drift with felt piano plucks and airy harmonic pads leaving spacious room for intimate speech";
  } else if (
    /podcast|interview|chat|talk|lesson|guide|tutorial|explain|deep dive|review|conversation|episode/.test(
      combined
    )
  ) {
    style = "podcast-rhodes";
    bpm = 84;
    prompt =
      "Warm lo-fi Rhodes podcast bed with intimate soft pulse and clean midrange clarity for conversational voiceover";
  }

  return { prompt, bpm, style };
}

export function estimateAudioEnergyOffline(buffer: AudioBuffer): {
  estimatedBpm: number;
  suggestedStyle: LocalSynthStyle;
  suggestedIntensity: GrooveIntensity;
} {
  const data = buffer.getChannelData(0);
  const sr = buffer.sampleRate;
  const windowSamples = Math.max(1, Math.floor(sr * 0.05));
  const energies: number[] = [];

  for (let i = 0; i < data.length; i += windowSamples) {
    let sum = 0;
    const end = Math.min(data.length, i + windowSamples);
    for (let j = i; j < end; j++) {
      sum += data[j] * data[j];
    }
    energies.push(Math.sqrt(sum / Math.max(1, end - i)));
  }

  const avgRms = energies.reduce((a, b) => a + b, 0) / Math.max(1, energies.length);
  let transients = 0;
  for (let i = 1; i < energies.length; i++) {
    if (energies[i] > energies[i - 1] * 1.65 && energies[i] > avgRms * 1.2) {
      transients++;
    }
  }
  const transientsPerSec = transients / Math.max(1, buffer.duration);
  const suggestedIntensity: GrooveIntensity =
    transientsPerSec > 2.2 || avgRms > 0.16
      ? "punchy"
      : transientsPerSec > 1.1
        ? "balanced"
        : "chill";

  const estimatedBpm =
    suggestedIntensity === "punchy" ? 114 : suggestedIntensity === "balanced" ? 96 : 82;
  const suggestedStyle: LocalSynthStyle =
    suggestedIntensity === "punchy"
      ? "creator-energy"
      : suggestedIntensity === "balanced"
        ? "reel-groove"
        : "podcast-rhodes";

  return { estimatedBpm, suggestedStyle, suggestedIntensity };
}

export async function generateLocalUnderscoreWav(
  options: LocalSynthOptions
): Promise<{ blob: Blob; dataUrl: string; durationSec: number }> {
  const sampleRate = 48000;
  const durationSec = Math.min(90, Math.max(10, options.durationSec));
  const bpm = Math.min(150, Math.max(60, options.bpm || 96));
  const style = options.style;
  const texture: InstrumentTexture =
    options.instrumentTexture ||
    LOCAL_SYNTH_PRESETS.find((p) => p.id === style)?.defaultTexture ||
    "rhodes";
  const intensity: GrooveIntensity = options.intensity || "balanced";

  const frameCount = Math.ceil(durationSec * sampleRate);
  const offline = new OfflineAudioContext(2, frameCount, sampleRate);

  const masterBus = offline.createGain();
  masterBus.gain.value = intensity === "punchy" ? 0.78 : intensity === "chill" ? 0.62 : 0.72;

  // Carve a gentle pocket around 2.6 kHz so Hinglish/English speech sits cleanly on top
  const voicePocketEq = offline.createBiquadFilter();
  voicePocketEq.type = "peaking";
  voicePocketEq.frequency.value = 2600;
  voicePocketEq.Q.value = 0.85;
  voicePocketEq.gain.value = -3.8;

  const limiter = offline.createDynamicsCompressor();
  limiter.threshold.value = -10;
  limiter.knee.value = 8;
  limiter.ratio.value = 4;
  limiter.attack.value = 0.005;
  limiter.release.value = 0.15;

  masterBus.connect(voicePocketEq);
  voicePocketEq.connect(limiter);
  limiter.connect(offline.destination);

  const noiseBuf = createNoiseBuffer(offline, 0.25);
  const stepSec = 60 / bpm / 4; // 16th note duration
  const totalSteps = Math.floor(durationSec / stepSec);

  const chordMap: Record<LocalSynthStyle, number[][]> = {
    "reel-groove": [
      [53, 57, 60, 64],
      [52, 55, 59, 62],
      [50, 53, 57, 60],
      [48, 52, 55, 59],
    ],
    "podcast-rhodes": [
      [48, 55, 59, 64],
      [57, 60, 64, 67],
      [53, 57, 60, 64],
      [55, 59, 62, 65],
    ],
    "creator-energy": [
      [57, 60, 64, 67],
      [53, 57, 60, 64],
      [48, 52, 55, 60],
      [55, 59, 62, 67],
    ],
    "cinematic-tension": [
      [45, 52, 57, 60],
      [41, 48, 53, 60],
      [43, 50, 55, 59],
      [45, 52, 57, 64],
    ],
    "acoustic-ambient": [
      [50, 57, 62, 66],
      [47, 54, 59, 62],
      [43, 50, 55, 59],
      [45, 52, 57, 61],
    ],
  };

  const chords = chordMap[style];
  const barSteps = 16;

  // Render bar-level chord beds shaped by InstrumentTexture
  for (let step = 0; step < totalSteps; step += barSteps) {
    const t = step * stepSec;
    const barIdx = Math.floor(step / barSteps) % chords.length;
    const chord = chords[barIdx];
    const barLen = Math.min(barSteps * stepSec, durationSec - t);
    if (barLen <= 0.1) break;

    chord.forEach((midi, noteIdx) => {
      const osc = offline.createOscillator();
      osc.type =
        texture === "cinematic-strings"
          ? "sawtooth"
          : texture === "electronic-pluck"
            ? "triangle"
            : "sine";
      osc.frequency.setValueAtTime(midiToFreq(midi), t);

      const filter = offline.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(
        texture === "cinematic-strings"
          ? 880
          : texture === "piano"
            ? 1450
            : texture === "electronic-pluck"
              ? 1950
              : 1650,
        t
      );

      const panner = offline.createStereoPanner();
      panner.pan.setValueAtTime((noteIdx - 1.5) * 0.28, t);

      const env = offline.createGain();
      const peakGain = texture === "cinematic-strings" ? 0.055 : 0.075;
      const attack = texture === "cinematic-strings" ? 0.22 : texture === "piano" ? 0.025 : 0.07;
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(peakGain, t + attack);
      env.gain.exponentialRampToValueAtTime(peakGain * 0.5, t + Math.max(0.25, barLen * 0.85));
      env.gain.linearRampToValueAtTime(0.0001, t + barLen);

      osc.connect(filter);
      filter.connect(panner);
      panner.connect(env);
      env.connect(masterBus);

      osc.start(t);
      osc.stop(t + barLen + 0.05);
    });

    const rootMidi = chord[0] - 12;
    const bassOsc = offline.createOscillator();
    bassOsc.type = style === "creator-energy" || intensity === "punchy" ? "triangle" : "sine";
    bassOsc.frequency.setValueAtTime(midiToFreq(rootMidi), t);

    const bassEnv = offline.createGain();
    const bassPeak = intensity === "punchy" ? 0.26 : intensity === "chill" ? 0.14 : 0.21;
    bassEnv.gain.setValueAtTime(0.0001, t);
    bassEnv.gain.linearRampToValueAtTime(bassPeak, t + 0.03);
    bassEnv.gain.exponentialRampToValueAtTime(0.001, t + barLen);

    bassOsc.connect(bassEnv);
    bassEnv.connect(masterBus);
    bassOsc.start(t);
    bassOsc.stop(t + barLen + 0.04);
  }

  // Render rhythmic pulse, drums & melodic plucks per 16th step
  for (let step = 0; step < totalSteps; step++) {
    const t = step * stepSec;
    const stepInBar = step % 16;
    const barIdx = Math.floor(step / 16) % chords.length;
    const chord = chords[barIdx];

    const hasKick =
      intensity === "punchy"
        ? stepInBar % 4 === 0 || stepInBar === 10
        : style === "creator-energy"
          ? stepInBar % 4 === 0
          : style === "reel-groove"
            ? stepInBar === 0 || stepInBar === 6 || stepInBar === 10
            : style === "podcast-rhodes"
              ? stepInBar === 0 || stepInBar === 10
              : style === "cinematic-tension"
                ? stepInBar === 0 || stepInBar === 8
                : false;

    if (hasKick) {
      const kickOsc = offline.createOscillator();
      kickOsc.type = "sine";
      kickOsc.frequency.setValueAtTime(intensity === "punchy" ? 142 : 128, t);
      kickOsc.frequency.exponentialRampToValueAtTime(40, t + 0.14);

      const kickGain = offline.createGain();
      kickGain.gain.setValueAtTime(intensity === "chill" ? 0.28 : 0.44, t);
      kickGain.gain.exponentialRampToValueAtTime(0.001, t + 0.24);

      kickOsc.connect(kickGain);
      kickGain.connect(masterBus);
      kickOsc.start(t);
      kickOsc.stop(t + 0.26);
    }

    const hasSnare =
      (style === "reel-groove" || style === "creator-energy" || style === "podcast-rhodes" || intensity === "punchy") &&
      (stepInBar === 4 || stepInBar === 12);

    if (hasSnare) {
      const noise = offline.createBufferSource();
      noise.buffer = noiseBuf;

      const bp = offline.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 1850;
      bp.Q.value = 1.4;

      const snareGain = offline.createGain();
      snareGain.gain.setValueAtTime(
        intensity === "punchy" ? 0.18 : intensity === "chill" ? 0.06 : 0.13,
        t
      );
      snareGain.gain.exponentialRampToValueAtTime(0.001, t + 0.11);

      noise.connect(bp);
      bp.connect(snareGain);
      snareGain.connect(masterBus);
      noise.start(t);
      noise.stop(t + 0.12);
    }

    const hasHat =
      intensity === "punchy" || style === "reel-groove" || style === "creator-energy"
        ? stepInBar % 2 === 0
        : style === "podcast-rhodes"
          ? stepInBar % 4 === 2
          : false;

    if (hasHat) {
      const hat = offline.createBufferSource();
      hat.buffer = noiseBuf;
      const hp = offline.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 7200;

      const hatGain = offline.createGain();
      hatGain.gain.setValueAtTime(
        (stepInBar % 4 === 0 ? 0.045 : 0.025) * (intensity === "chill" ? 0.55 : 1),
        t
      );
      hatGain.gain.exponentialRampToValueAtTime(0.0005, t + 0.045);

      hat.connect(hp);
      hp.connect(hatGain);
      hatGain.connect(masterBus);
      hat.start(t);
      hat.stop(t + 0.05);
    }

    const hasPluck =
      texture === "electronic-pluck" || style === "creator-energy"
        ? stepInBar % 2 === 0
        : style === "acoustic-ambient" || style === "reel-groove" || texture === "piano"
          ? stepInBar === 0 || stepInBar === 3 || stepInBar === 8 || stepInBar === 11
          : style === "cinematic-tension"
            ? stepInBar % 4 === 0
            : false;

    if (hasPluck) {
      const note = chord[(stepInBar + barIdx) % chord.length] + 12;
      const pluckOsc = offline.createOscillator();
      pluckOsc.type = texture === "electronic-pluck" ? "triangle" : "sine";
      pluckOsc.frequency.setValueAtTime(midiToFreq(note), t);

      const pluckEnv = offline.createGain();
      pluckEnv.gain.setValueAtTime(0.0001, t);
      pluckEnv.gain.linearRampToValueAtTime(style === "acoustic-ambient" ? 0.06 : 0.075, t + 0.01);
      pluckEnv.gain.exponentialRampToValueAtTime(0.0005, t + 0.28);

      const pan = offline.createStereoPanner();
      pan.pan.setValueAtTime(stepInBar % 2 === 0 ? -0.22 : 0.22, t);

      pluckOsc.connect(pan);
      pan.connect(pluckEnv);
      pluckEnv.connect(masterBus);
      pluckOsc.start(t);
      pluckOsc.stop(t + 0.3);
    }
  }

  const fadeOutStart = Math.max(0, durationSec - 1.2);
  masterBus.gain.setValueAtTime(masterBus.gain.value, fadeOutStart);
  masterBus.gain.linearRampToValueAtTime(0.001, durationSec);

  const rendered = await offline.startRendering();
  const blob = encodeWavFromAudioBuffer(rendered);
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  return { blob, dataUrl, durationSec: rendered.duration };
}
