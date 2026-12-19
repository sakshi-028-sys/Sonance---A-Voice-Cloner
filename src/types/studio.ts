export type StudioTab = "understand" | "voice" | "music" | "mixer" | "search";

export type LibraryItemKind = "uploaded" | "voice" | "music" | "mix" | "blueprint";

export type TrackRole = "voice" | "music" | "sfx" | "music-mix" | "voice-music-master";

export type VoiceGender = "Male" | "Female";

export type EngineModeCategory =
  | "local-true-clone"
  | "cloud-standard-tts"
  | "cloud-voice-design"
  | "native-replication"
  | "browser-preview";

export type CloneExecutionRuntime = "browser-native" | "expert-python-server";

export type LocalCloneModelId =
  | "browser-chatterbox-multilingual"
  | "browser-pocket-hindi"
  | "browser-pocket-english"
  | "chatterbox-multilingual"
  | "indicf5";

export interface AudioAnalysisResult {
  title: string;
  summary: string;
  audioCategory: string;
  mood: string;
  energyLevel: string;
  estimatedBpm: number;
  keyTextures: string;
  speechCadence: string;
  recommendedBgMusicPrompt: string;
  recommendedDuckingDb: number;
  tags: string[];
}

export interface VoiceMatchCandidate {
  id: string;
  displayName: string;
  gender: VoiceGender;
  languageCode: string;
  pitch: string;
  description: string;
  similarityScore?: number;
  provider?: string;
  supportsTrueClone?: boolean;
  licenseNote?: string;
}

export type VoiceMasteringPreset =
  | "raw-reference"
  | "studio-pure"
  | "reel-punch"
  | "warm-friendly"
  | "raw";

export interface AcousticEvaluationReport {
  evaluatedAt: number;
  referenceDurationSec: number;
  generatedDurationSec: number;
  speakerEmbeddingSimilarityPct?: number | null;
  speakerVerificationModel?: string;
  speakerRawCosine?: number | null;
  speakerBandLabel?: string;
  sameSpeakerTypicalRange?: string;
  differentSpeakerTypicalRange?: string;
  honestCalibrationNote?: string;
  timbreSpectralScore: number;
  pitchMatchScore: number;
  rhythmCadenceScore: number;
  audioQualityScore: number;
  f0RefHz: number;
  f0GenHz: number;
  snrGenDb: number;
  clippingRatioGen: number;
  methodSummary: string;
  disclaimer: string;
}

export interface ClonedGenerationHistoryEntry {
  id: string;
  timestamp: number;
  scriptSnippet: string;
  language: string;
  modelId: LocalCloneModelId;
  modelVersion: string;
  executionProvider: string;
  durationSec: number;
  masteringPreset: VoiceMasteringPreset;
  libraryItemId?: string;
}

export interface ClonedSpeakerConditioning {
  sampleRate: number;
  speechDurationSec: number;
  estimatedPitchHz: number;
  snrDb: number;
  referenceHash: string;
  conditioningMethod: "speech-encoder-latents" | "mimi-speaker-latents" | "python-reference-wav";
}

export interface ClonedVoiceProfile {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  sourceFileName: string;
  sourceMimeType: string;
  sourceLibraryItemId?: string;
  referenceAudioId: string;
  rawReferenceAudioId?: string;
  auditionAudioId?: string;
  durationSec: number;
  speechDurationSec: number;
  trimStartSec: number;
  trimEndSec: number;
  sampleRate: number;
  snrDb: number;
  clippingRatio: number;
  silenceTrimmed: boolean;
  noiseReductionApplied: boolean;
  multiSpeakerWarning: boolean;
  musicRiskWarning: boolean;
  qualityStatus: "good" | "warning" | "insufficient";
  qualityWarnings: string[];
  referenceTranscript: string;
  transcriptSource: "none" | "transcribed" | "user-edited";
  authorizedOwnerConfirmed: boolean;
  languageHint: "auto" | "hi" | "en" | "hinglish";
  preferredModel: LocalCloneModelId;
  modelVersion?: string;
  speakerConditioning?: ClonedSpeakerConditioning;
  pronunciationEntries?: PronunciationEntry[];
  fidelityMode: "maximum-reference-fidelity" | "custom-delivery";
  customDeliveryNotes?: string;
  generationHistory?: ClonedGenerationHistoryEntry[];
  lastEvaluation?: AcousticEvaluationReport | null;
}

export interface PronunciationEntry {
  id: string;
  term: string;
  spokenForm: string;
  category: "brand" | "character" | "term";
  caseSensitive?: boolean;
}

export interface LocalEngineConfig {
  executionRuntime?: CloneExecutionRuntime;
  backendUrl: string;
  authToken?: string;
  preferredModel: LocalCloneModelId;
  targetSampleRate: 24000 | 48000;
  lufsTarget: -16 | -14 | -18;
  noiseReduceOutput: boolean;
  exaggeration?: number;
  cfgWeight?: number;
}

export interface GenerationDiagnostics {
  requestId: string;
  timestamp: number;
  engineId: string;
  engineLabel: string;
  engineCategory: EngineModeCategory;
  provider: string;
  modelVersion: string;
  localVsCloud: "local" | "cloud" | "browser";
  supportsReferenceCloning: boolean;
  languagesSupported: string;
  knownRequestLimits: string;
  status: "success" | "failed" | "cancelled";
  durationMs: number;
  nativeSampleRate: number;
  outputSampleRate: number;
  isUpsampled: boolean;
  errorMessage?: string;
}

export interface VoiceStyleProfile {
  id: string;
  name: string;
  gender: VoiceGender;
  languageCode?: string;
  spectralProfile?: string;
  sourceFileName: string;
  sourceMimeType: string;
  closestPrebuiltVoice: string;
  closestVoiceLabel?: string;
  similarityScore?: number;
  styleFitLabel?: string;
  voiceCandidates?: VoiceMatchCandidate[];
  languageMix: string;
  accentAndTimbre?: string;
  voiceDesignStyle: string;
  hookVoiceDesignStyle: string;
  bodyVoiceDesignStyle: string;
  punchlineVoiceDesignStyle: string;
  toneSummary: string;
  energyLevel: string;
  openingHookPattern: string;
  vocalPressureArc: string;
  pressurePoints: string;
  expressionAndSarcasm: string;
  pauseAndRhythmPattern: string;
  punchlineImpact: string;
  wordClarityNotes: string;
  recommendedMasteringPreset: VoiceMasteringPreset;
  speechRateWpm: number;
  rateCalibration?: number;
  targetPitchHz?: number;
  pitchCalibrationSemitones?: number;
  spectralTilt?: "Warm/Deep" | "Balanced" | "Bright/Crisp";
  referenceTranscript: string;
  createdAt: number;
  isBuiltInPreset?: boolean;
}

export interface LibraryItem {
  id: string;
  kind: LibraryItemKind;
  trackRole?: TrackRole;
  title: string;
  subtitle: string;
  promptOrTranscript: string;
  tags: string[];
  createdAt: number;
  durationSec?: number;
  mimeType?: string;
  hasAudio: boolean;
  coverImage?: string;
  bpm?: number;
  mood?: string;
  voiceProfileId?: string;
  clonedVoiceId?: string;
  voiceName?: string;
  engineUsed?: string;
  nativeSampleRate?: number;
  outputSampleRate?: number;
  voiceProfileSnapshot?: VoiceStyleProfile;
  analysis?: AudioAnalysisResult;
  embedding?: number[];
}

export interface DialogueTurn {
  id: string;
  speaker: "1" | "2";
  text: string;
}

export interface SpeechBlock {
  id: string;
  text: string;
  style: string;
  pauseAfterMs?: number;
  clonedVoiceId?: string;
  lastAudioDataUrl?: string;
  lastDurationSec?: number;
  lastEngineUsed?: string;
}

export interface MixerSettings {
  voiceItemId: string;
  musicItemId: string;
  voiceGain: number;
  musicGain: number;
  duckingDb: number;
  musicFadeInSec: number;
  musicFadeOutSec: number;
  musicOffsetSec: number;
  loopMusic: boolean;
  voiceMastering?: VoiceMasteringPreset;
}

export function inferTrackRole(item: LibraryItem): TrackRole {
  if (item.trackRole) return item.trackRole;
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const subtitle = (item.subtitle || "").toLowerCase();
  if (item.kind === "voice") return "voice";
  if (item.kind === "music") {
    return tags.includes("sfx") ? "sfx" : "music";
  }
  if (item.kind === "mix") {
    if (tags.includes("music-only") || subtitle.includes("music only")) {
      return "music-mix";
    }
    return "voice-music-master";
  }
  if (tags.includes("bg") || tags.includes("bgm") || tags.includes("music")) {
    return "music";
  }
  if (tags.includes("sfx")) return "sfx";
  return "voice";
}

export const STUDIO_VOICES: ReadonlyArray<{
  name: string;
  label: string;
  gender: VoiceGender;
  languageCode: string;
  tone: string;
  bestFor: string;
}> = [
  {
    name: "en-us-fola",
    label: "Fola (Flagship Studio)",
    gender: "Female",
    languageCode: "en-US",
    tone: "Clear and friendly · Medium pitch",
    bestFor: "AI Studio default natural Hinglish/English narration & clarity",
  },
  {
    name: "en-in-commercial-1",
    label: "Desi Creator (en-IN)",
    gender: "Male",
    languageCode: "en-IN",
    tone: "23yo Indian Hinglish Influencer · Enthusiastic & fun",
    bestFor: "Viral Hinglish Reels, high-energy buddy sarcasm",
  },
  {
    name: "en-in-commercial-2",
    label: "Desi Youth Female (en-IN)",
    gender: "Female",
    languageCode: "en-IN",
    tone: "24yo Indian Hinglish Influencer · Bright & youthful",
    bestFor: "Upbeat Hinglish Reels, playful shararat & hooks",
  },
  {
    name: "en-in-commercial-3",
    label: "Confident Creator Female (en-IN)",
    gender: "Female",
    languageCode: "en-IN",
    tone: "22yo Indian Hinglish Influencer · Clear & sharp",
    bestFor: "Explainers, sharp contrast points & punchlines",
  },
  {
    name: "hi-in-podcaster-8",
    label: "Delhi Host (hi-IN)",
    gender: "Male",
    languageCode: "hi-IN",
    tone: "Delhi Hindi/Urdu Radio Host · Engaging & fun",
    bestFor: "Storytelling, friendly roast & dramatic timing",
  },
  {
    name: "Puck",
    label: "Puck (Studio)",
    gender: "Male",
    languageCode: "en-US",
    tone: "Upbeat, energetic tenor",
    bestFor: "Reel King hooks, friendly sarcasm, high energy",
  },
  {
    name: "Fenrir",
    label: "Fenrir (Studio)",
    gender: "Male",
    languageCode: "en-US",
    tone: "Textured, commanding mid-low",
    bestFor: "Punchy storytelling, dramatic comic timing",
  },
  {
    name: "Charon",
    label: "Charon (Studio)",
    gender: "Male",
    languageCode: "en-US",
    tone: "Deep, open-throat baritone",
    bestFor: "Bold authority, sustained chest pressure",
  },
  {
    name: "Kore",
    label: "Kore (Studio)",
    gender: "Female",
    languageCode: "en-US",
    tone: "Firm, ultra-clear alto",
    bestFor: "Reel Queen Hinglish hooks, clean diction, friendly host",
  },
  {
    name: "Zephyr",
    label: "Zephyr (Studio)",
    gender: "Female",
    languageCode: "en-US",
    tone: "Bright, playful conversational light",
    bestFor: "Witty banter, fast Hinglish storytelling & shararat",
  },
  {
    name: "Aoede",
    label: "Aoede (Studio)",
    gender: "Female",
    languageCode: "en-US",
    tone: "Breezy, light & relaxed · Medium pitch",
    bestFor: "Lifestyle vlogs, conversational scripts",
  },
  {
    name: "Achird",
    label: "Achird (Studio)",
    gender: "Male",
    languageCode: "en-US",
    tone: "Friendly, approachable & warm · Lower-mid",
    bestFor: "Casual walkthroughs, tutorials & friendly vlogs",
  },
  {
    name: "Despina",
    label: "Despina (Studio)",
    gender: "Female",
    languageCode: "en-US",
    tone: "Smooth, mellow & polished",
    bestFor: "Ads, explainers & calm narration",
  },
  {
    name: "Orus",
    label: "Orus (Studio)",
    gender: "Male",
    languageCode: "en-US",
    tone: "Firm, serious & direct",
    bestFor: "News briefs, authority readouts & trailers",
  },
];

export const HINGLISH_REEL_PRESETS: VoiceStyleProfile[] = [
  {
    id: "preset-reel-king-dost",
    name: "Reel King — Dost & Shararat",
    gender: "Male",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "en-in-commercial-1",
    closestVoiceLabel: "23yo Indian Hinglish Creator (en-IN)",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Native Indian Hinglish creator, 20s-30s bright open-chest tenor, authentic Delhi/Mumbai dost cadence",
    voiceDesignStyle:
      "Native Indian Hinglish male Reel creator: energetic friendly buddy vibe with natural sarcasm and shararat, open resonant chest projection from first word to last, crisp Hindi and Indian-English pronunciation without slurring.",
    hookVoiceDesignStyle:
      "Immediate high-pressure attention-grabbing opening hook from syllable one: native Indian Hinglish male voice, open chest attack, upward hook lift, urgent dost energy with zero hesitation.",
    bodyVoiceDesignStyle:
      "Authentic Indian Hinglish friendly storytelling like talking to a close friend, subtle playful sarcasm and smirk in the voice, deliberate staccato stress on every key pressure word, tight comic-timing micro-pauses, clear Hindi and English diction.",
    punchlineVoiceDesignStyle:
      "Full-volume open chest projection right through the very last punchline syllable, zero vocal fade or volume drop at the end, cheeky confident emphasis and crisp comedic landing.",
    toneSummary: "Male friendly buddy warmth, playful sarcasm, sharp shararat & full Reel energy",
    energyLevel: "High-Energy",
    openingHookPattern:
      "Immediate vocal pressure on word one with upward hook lift and crisp 180ms beat before setup",
    vocalPressureArc: "Sustained open-throat chest volume from first word to final syllable",
    pressurePoints: "Hard, crisp stress on contrast words, numbers, and punch nouns",
    expressionAndSarcasm: "Dost-style banter, natural dry sarcasm, and playful mischief",
    pauseAndRhythmPattern: "Tight 150-240ms comic-timing pauses right before punchwords",
    punchlineImpact: "Full-power projection on final phrase without trailing off",
    wordClarityNotes: "Clean Hindi dental/retroflex clarity + crisp Indian-English words, zero slurring",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 162,
    referenceTranscript:
      "Bhai ek second ruko... Sach bataun toh yeh trick koi nahi batata, par aaj apan bilkul open kar denge!",
    createdAt: 1734000000101,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-king-roast",
    name: "Reel King — Desi Roast & Comedy",
    gender: "Male",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "Puck",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Expressive Indian Hinglish male comedian, quick bright vocal snap, playful eyebrow-raise inflection",
    voiceDesignStyle:
      "Fast-talking Indian Hinglish male comedy creator: mischievous dost tone, exaggerated ironic stress on funny English-Hindi twists, tight stand-up comic timing pauses, loud open finish.",
    hookVoiceDesignStyle:
      "Explosive, smiling opening hook on word one—playful shock and instant scroll-stopping Indian Hinglish energy.",
    bodyVoiceDesignStyle:
      "Quick, sharp Hinglish comedy banter with heavy vocal smile, dramatic micro-pauses before punchwords, unmistakable Indian-English + Hindi articulation, playful teasing sarcasm.",
    punchlineVoiceDesignStyle:
      "High-volume comedic mic-drop finish—open throat holding full punch right through the final word.",
    toneSummary: "Male witty desi roast, rapid Hinglish humor, bright mischievous energy",
    energyLevel: "High-Energy",
    openingHookPattern: "Playful disbelief jump on syllable one followed by a tight comedic beat",
    vocalPressureArc: "High forward energy with punchy dynamic peaks on twist words",
    pressurePoints: "Exaggerated staccato emphasis on ironic English words and Hindi slang",
    expressionAndSarcasm: "Teasing best-friend roast with audible grin and shararat",
    pauseAndRhythmPattern: "Snappy 180-260ms comedic setup-to-punchline silence beats",
    punchlineImpact: "Loud, grinning final-word snap without losing chest support",
    wordClarityNotes: "Crystal-clear fast Hinglish consonant transitions",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 170,
    referenceTranscript:
      "Arre bhai... log subah uth ke hustle karte hain, aur apan subah uth ke pehle snooze button ko salute maarte hain!",
    createdAt: 1734000000106,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-queen-kore",
    name: "Reel Queen — Dost & Shararat",
    gender: "Female",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "en-in-commercial-2",
    closestVoiceLabel: "24yo Indian Hinglish Creator (en-IN)",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Native Indian Hinglish female creator, warm expressive forward alto, crisp urban Indian diction",
    voiceDesignStyle:
      "Native Indian Hinglish female Reel creator: upbeat, expressive best-friend vibe with playful sarcasm, crisp Hindi and Indian-English articulation, open forward vocal projection from word one through the final punchline.",
    hookVoiceDesignStyle:
      "Bright, smiling, high-pressure Indian Hinglish female opening hook from the very first word—commanding instant viewer attention with confident attack.",
    bodyVoiceDesignStyle:
      "Expressive Indian Hinglish female storytelling with warm best-friend sarcasm, crisp pressure on key words, natural Hindi and English pronunciation, and tight comic-timing pauses.",
    punchlineVoiceDesignStyle:
      "Crisp, full-power female vocal finish right through the final syllable with playful smirk and zero volume drop.",
    toneSummary: "Female confident best-friend vibe, sharp Hinglish clarity & playful sarcasm",
    energyLevel: "High-Energy",
    openingHookPattern: "Bright smiling pitch lift and firm word-one pressure to stop the scroll",
    vocalPressureArc: "Consistent clear forward projection without dropping energy",
    pressurePoints: "Crisp upbeat emphasis on contrast words and English terms",
    expressionAndSarcasm: "Best-friend warmth mixed with witty teasing humor and shararat",
    pauseAndRhythmPattern: "Snappy 140-200ms rhythmic pauses for high Reel retention",
    punchlineImpact: "Clean, high-energy finish with zero fade-out",
    wordClarityNotes: "Studio-grade Hindi and Indian-English diction with crisp consonants",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 164,
    referenceTranscript:
      "Suno, agar yeh ek cheez fix kar li na... toh aapke next reel ka watch time double hone se koi nahi rok sakta!",
    createdAt: 1734000000102,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-king-heavy",
    name: "Storyteller Boss — Punch & Drama",
    gender: "Male",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "Fenrir",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Native Indian Hinglish male storyteller, rich textured mid-low chest resonance, cinematic weight",
    voiceDesignStyle:
      "Commanding Indian Hinglish male Reel storyteller with rich textured chest resonance, sharp comic timing, playful irony, and rock-solid vocal pressure through every punchline.",
    hookVoiceDesignStyle:
      "Deep, magnetic Indian Hinglish male opening hook pressure on word one—bold, direct, impossible to scroll past, crisp articulation.",
    bodyVoiceDesignStyle:
      "Engaging Indian Hinglish conversational flow with dramatic beat pauses, sharp emphasis on pressure words, friendly sarcastic edge, and crystal-clear Hindi-English transitions.",
    punchlineVoiceDesignStyle:
      "Heavy, resonant final-word impact—full open chest voice holding steady power right to the period.",
    toneSummary: "Male commanding yet friendly, witty irony, high-contrast storytelling",
    energyLevel: "Dramatic",
    openingHookPattern: "Firm chest-voice anchor on first two words followed by a sharp curiosity drop",
    vocalPressureArc: "Steady resonant projection with deliberate dynamic spikes",
    pressurePoints: "Heavy vocal weight on action verbs and twist words",
    expressionAndSarcasm: "Confident older-brother sarcasm with dramatic comedic timing",
    pauseAndRhythmPattern: "Cinematic 220-300ms dramatic pauses before reveals",
    punchlineImpact: "Unapologetic full-throat punch on the closing line",
    wordClarityNotes: "Deliberate syllable separation on fast Hinglish phrases",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 148,
    referenceTranscript:
      "Dekho yaar, log bolte hain impossible hai... par jab game samajh aa jaaye, toh rules khud badal jaate hain!",
    createdAt: 1734000000103,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-tech-dost",
    name: "Tech & Money Dost — Crisp Explainer",
    gender: "Male",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "Fenrir",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Sharp urban Indian Hinglish creator, articulate chest-forward midtone, high-trust smart buddy energy",
    voiceDesignStyle:
      "Smart urban Indian Hinglish male creator for tech, AI, and finance Reels: razor-sharp English product/business terms paired with natural Hindi idioms, playful skepticism, sustained forward vocal energy.",
    hookVoiceDesignStyle:
      "Punchy, urgent Indian Hinglish opening question/claim with crisp consonant attack on word one.",
    bodyVoiceDesignStyle:
      "Clear, rhythmic Hindi-English switching with clean emphasis on numbers, stats, and contrast words, friendly ironic wink, tight pacing.",
    punchlineVoiceDesignStyle:
      "Crisp, assertive closing takeaway delivered at full volume with zero fade.",
    toneSummary: "Male smart, articulate, high-energy Hinglish tech/finance storyteller",
    energyLevel: "High-Energy",
    openingHookPattern: "Sharp curiosity hook in first 1.5 seconds with elevated vocal focus",
    vocalPressureArc: "Consistent clear broadcast loudness with rhythmic peaks",
    pressurePoints: "Clean punch on numbers, brand names, and contrast words",
    expressionAndSarcasm: "Smart insider friend calling out myths with light humor",
    pauseAndRhythmPattern: "Clean 150ms info-beats separating key facts",
    punchlineImpact: "Confident, decisive closing statement at full chest power",
    wordClarityNotes: "Exact English technical pronunciation blended smoothly into Hindi grammar",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 160,
    referenceTranscript:
      "90 percent log yeh galti free mein karte hain... jabki ek simple setting change karke pura output pro ban sakta hai!",
    createdAt: 1734000000107,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-queen-zephyr",
    name: "Vibe Creator — Bright & Playful",
    gender: "Female",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "Zephyr",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Bright urban Indian Hinglish female speaker, agile expressive highs, bubbly comedic spark",
    voiceDesignStyle:
      "Fast-paced, witty Indian Hinglish female creator with sharp comedic spark, lively conversational charm, distinct emphasis on pressure words, and punchy modern Reel pacing.",
    hookVoiceDesignStyle:
      "Quick, punchy Indian Hinglish female opening hook with playful curiosity and crisp word-one energy.",
    bodyVoiceDesignStyle:
      "Fast, natural Indian Hinglish banter with raised-eyebrow sarcasm, crisp English-Hindi switching, and tight comic pauses.",
    punchlineVoiceDesignStyle:
      "Bright, cheeky punchline hit with full presence right through the final word.",
    toneSummary: "Female fast-paced, witty, bubbly shararat & sharp comedic timing",
    energyLevel: "High-Energy",
    openingHookPattern: "Snappy, intrigued vocal lift from the very first word",
    vocalPressureArc: "Agile forward brightness with crisp dynamic accents",
    pressurePoints: "Quick rhythmic punches on twist words and slang",
    expressionAndSarcasm: "Playful banter and smart witty commentary",
    pauseAndRhythmPattern: "Fast micro-beats (120-180ms) tuned for short-form Reels",
    punchlineImpact: "Crisp upbeat mic-drop landing with zero trail-off",
    wordClarityNotes: "Clear modern Indian Hinglish pronunciation at high speed",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 172,
    referenceTranscript:
      "Wait, sach mein? Log abhi bhi wahi purana tareeka use kar rahe hain... jabki smart shortcut bilkul saamne hai!",
    createdAt: 1734000000104,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-queen-boss",
    name: "Boss Creator — Sharp & Sarcastic",
    gender: "Female",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "Kore",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Confident Indian Hinglish female lead, rich grounded vocal weight, effortless witty edge",
    voiceDesignStyle:
      "Bold Indian Hinglish female creator with fearless open-throat confidence, razor-sharp dry sarcasm, deliberate micro-pauses before truth bombs, and full-volume closing impact.",
    hookVoiceDesignStyle:
      "Commanding, unapologetic Indian Hinglish female hook on word one—zero fluff, instant authority.",
    bodyVoiceDesignStyle:
      "Grounded, slightly ironic best-friend delivery with crisp stress on contrast words and clean Hindi-English transitions.",
    punchlineVoiceDesignStyle:
      "Unwavering full-power final phrase with confident smirk and zero vocal drop.",
    toneSummary: "Female bold, witty, deadpan sarcasm & authoritative Reel presence",
    energyLevel: "High-Energy",
    openingHookPattern: "Direct, assertive chest-supported opening phrase",
    vocalPressureArc: "Locked-in forward power with sharp emphasis peaks",
    pressurePoints: "Deliberate punch on reality-check nouns and verbs",
    expressionAndSarcasm: "Effortless smart sarcasm with warm conversational edge",
    pauseAndRhythmPattern: "Measured 200ms truth-bomb pauses",
    punchlineImpact: "Clean, commanding final-syllable lock",
    wordClarityNotes: "Ultra-clean Hindi and Indian-English enunciation",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 154,
    referenceTranscript:
      "Sach sunna hai? Algorithm ko blame karna band karo... pehle apni first three seconds ki hook theek karo!",
    createdAt: 1734000000108,
    isBuiltInPreset: true,
  },
  {
    id: "preset-reel-bold-charon",
    name: "Bold Anchor — Open & Fearless",
    gender: "Male",
    sourceFileName: "Commercial-Safe Studio Persona",
    sourceMimeType: "preset/studio",
    closestPrebuiltVoice: "Charon",
    languageMix: "Hinglish (Hindi + English)",
    accentAndTimbre: "Deep Indian Hinglish male baritone, heavy open-throat projection, high-impact cinematic timbre",
    voiceDesignStyle:
      "Deep, open, fearless Indian Hinglish male voice with unwavering chest pressure from start to finish, sharp sarcastic bite, and authoritative comic timing.",
    hookVoiceDesignStyle:
      "Thunderous, clear Indian Hinglish male opening hook pressure—commands immediate silence and focus from the first syllable.",
    bodyVoiceDesignStyle:
      "Unwavering vocal pressure, crisp Hindi-English clarity, razor-sharp sarcastic pauses, and distinct emphasis on every power word.",
    punchlineVoiceDesignStyle:
      "Rock-solid closing punch with full vocal weight and zero breathy drop-off.",
    toneSummary: "Male bold, open-voiced, witty, zero-hesitation authority",
    energyLevel: "High-Energy",
    openingHookPattern: "Strong low-mid chest attack on the first word",
    vocalPressureArc: "100% locked-in open projection end to end",
    pressurePoints: "Sharp downward inflection on critical facts and twists",
    expressionAndSarcasm: "Deadpan buddy sarcasm with confident delivery",
    pauseAndRhythmPattern: "Measured cinematic beats that let punchlines breathe",
    punchlineImpact: "Decisive, full-volume final syllable",
    wordClarityNotes: "Exact pronunciation of both Hindi idioms and English tech/business words",
    recommendedMasteringPreset: "reel-punch",
    speechRateWpm: 152,
    referenceTranscript:
      "Seedhi baat bolun? Half log sirf plan banate reh jaate hain... aur baaki half action leke nikal jaate hain!",
    createdAt: 1734000000105,
    isBuiltInPreset: true,
  },
];

export const STARTER_BLUEPRINTS: LibraryItem[] = [
  {
    id: "blueprint-cinematic-score",
    kind: "blueprint",
    title: "Golden Hour Architectural Score",
    subtitle: "Cinematic Underscore · 84 BPM · Instrumental",
    promptOrTranscript:
      "Warm felt piano ostinato layered with subtle bowed cello harmonics and airy analog tape pads at 84 BPM, spacious midrange tailored for documentary voiceover",
    tags: ["cinematic", "felt piano", "cello", "documentary", "warm", "storytelling"],
    createdAt: 1734000000001,
    hasAudio: false,
    bpm: 84,
    mood: "Reflective, Cinematic, Spacious",
    coverImage: "/src/assets/images/cover_cinematic_score_1797065734478.jpg",
  },
  {
    id: "blueprint-ambient-drift",
    kind: "blueprint",
    title: "Nordic Twilight Ambient Drift",
    subtitle: "Ambient Texture · 68 BPM · Instrumental",
    promptOrTranscript:
      "Serene atmospheric synthesizer drones with distant granular glass bells and gentle low-pass filtered ocean noise at 68 BPM, calm minimal underscore for meditation or narration",
    tags: ["ambient", "nordic", "serene", "synth", "minimal", "calm"],
    createdAt: 1734000000002,
    hasAudio: false,
    bpm: 68,
    mood: "Calm, Ethereal, Deep",
    coverImage: "/src/assets/images/cover_ambient_drift_1797065734523.jpg",
  },
  {
    id: "blueprint-podcast-groove",
    kind: "blueprint",
    title: "Midnight Vinyl Podcast Groove",
    subtitle: "Lo-Fi Rhodes · 92 BPM · Instrumental",
    promptOrTranscript:
      "Crisp brushed snare pocket with warm Rhodes electric piano chords, subtle upright bass pulse, and gentle vinyl warmth at 92 BPM, unobtrusive conversational podcast & Hinglish reel bed",
    tags: ["podcast", "rhodes", "lo-fi", "groove", "conversational", "hinglish", "comedy", "reel"],
    createdAt: 1734000000003,
    hasAudio: false,
    bpm: 92,
    mood: "Warm, Focused, Modern",
    coverImage: "/src/assets/images/cover_podcast_groove_1797065734679.jpg",
  },
  {
    id: "blueprint-acoustic-morning",
    kind: "blueprint",
    title: "Sunlit Oak Acoustic Morning",
    subtitle: "Fingerpicked Guitar · 98 BPM · Instrumental",
    promptOrTranscript:
      "Intimate nylon-string acoustic guitar fingerpicking with soft upright piano accents and light shaker pulse at 98 BPM, optimistic lifestyle, creator hook and tutorial background music",
    tags: ["acoustic", "guitar", "morning", "optimistic", "clean", "upbeat", "tech", "reel"],
    createdAt: 1734000000004,
    hasAudio: false,
    bpm: 98,
    mood: "Optimistic, Organic, Intimate",
    coverImage: "/src/assets/images/cover_acoustic_morning_1797065736098.jpg",
  },
];
