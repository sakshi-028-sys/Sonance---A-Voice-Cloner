import { useEffect, useRef, useState } from "react";
import {
  AudioLines,
  Copy,
  Check,
  Mic,
  Music,
  Search,
  Sliders,
  Square,
  Upload,
} from "lucide-react";
import type { AudioAnalysisResult, LibraryItem } from "../types/studio";
import { fileToBase64, formatDuration } from "../utils/audioStorage";
import { decodeAudioDataUrl, extractCompactWavForAnalysis } from "../utils/audioMixer";
import { estimateAudioEnergyOffline, suggestBgMusicPromptOffline } from "../utils/audioSynth";
import { analyzeReferenceAudio } from "../utils/referencePreprocess";
import { transcribeAudioLocalClient } from "../utils/browserCloneClient";
import {
  formatMicError,
  startMicRecording,
  type ActiveMicSession,
} from "../utils/micRecorder";
import { WaveformPlayer } from "./WaveformPlayer";

interface Mp3UnderstandViewProps {
  onAddLibraryItem: (item: LibraryItem, audioDataUrl?: string) => Promise<void>;
  onSendToMusic: (prompt: string, bpm?: number) => void;
  onSendToMixerVoice: (itemId: string) => void;
  onSearchWithItem: (item: LibraryItem, audioDataUrl: string) => void;
  onSendToTrueVoiceClone: (media: {
    dataUrl: string;
    mimeType: string;
    fileName: string;
    sourceLibraryItemId?: string;
    transcriptHint?: string;
  }) => void;
}

export function Mp3UnderstandView({
  onAddLibraryItem,
  onSendToMusic,
  onSendToMixerVoice,
  onSearchWithItem,
  onSendToTrueVoiceClone,
}: Mp3UnderstandViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const micSessionRef = useRef<ActiveMicSession | null>(null);

  const [fileName, setFileName] = useState<string>("");
  const [mimeType, setMimeType] = useState<string>("audio/mpeg");
  const [audioDataUrl, setAudioDataUrl] = useState<string>("");
  const [durationSec, setDurationSec] = useState<number>(0);

  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeStatus, setAnalyzeStatus] = useState<string>("");
  const [runLocalWhisper, setRunLocalWhisper] = useState(true);
  const [error, setError] = useState<string>("");
  const [copied, setCopied] = useState(false);

  const [transcript, setTranscript] = useState<string>("");
  const [analysis, setAnalysis] = useState<AudioAnalysisResult | null>(null);
  const [savedItem, setSavedItem] = useState<LibraryItem | null>(null);

  const isVideoFile = mimeType.startsWith("video/") || fileName.toLowerCase().endsWith(".mp4");

  useEffect(() => {
    if (!isRecording) {
      setRecordingSec(0);
      return;
    }
    const id = setInterval(() => {
      setRecordingSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [isRecording]);

  useEffect(() => {
    return () => {
      micSessionRef.current?.cancel();
      micSessionRef.current = null;
    };
  }, []);

  const loadBlob = async (
    file: Blob,
    name: string,
    mime: string,
    precomputed?: { base64: string; dataUrl: string; durationSec?: number }
  ) => {
    setError("");
    setAnalysis(null);
    setTranscript("");
    setSavedItem(null);

    const { dataUrl } = precomputed ?? (await fileToBase64(file));
    setFileName(name);
    setMimeType(mime || (name.toLowerCase().endsWith(".mp4") ? "video/mp4" : "audio/mpeg"));
    setAudioDataUrl(dataUrl);

    try {
      const decoded = await decodeAudioDataUrl(dataUrl);
      setDurationSec(decoded.duration);
    } catch {
      setDurationSec(precomputed?.durationSec ?? 0);
    }
  };

  const handleFileChange = async (file?: File) => {
    if (!file) return;
    if (file.size > 40 * 1024 * 1024) {
      setError("Please select an MP3 or MP4 file under 40 MB.");
      return;
    }
    await loadBlob(file, file.name, file.type || "audio/mpeg");
  };

  const toggleRecording = async () => {
    if (isRecording) {
      const session = micSessionRef.current;
      micSessionRef.current = null;
      setIsRecording(false);
      if (!session) return;
      try {
        const rec = await session.stop();
        await loadBlob(rec.blob, rec.fileName, rec.mimeType, {
          base64: rec.base64,
          dataUrl: rec.dataUrl,
          durationSec: rec.durationSec,
        });
      } catch (err) {
        setError(formatMicError(err));
      }
      return;
    }

    setError("");
    try {
      const session = await startMicRecording();
      micSessionRef.current = session;
      setIsRecording(true);
    } catch (err) {
      micSessionRef.current = null;
      setIsRecording(false);
      setError(formatMicError(err));
    }
  };

  const handleAnalyze = async () => {
    if (!audioDataUrl) return;
    setIsAnalyzing(true);
    setError("");
    setAnalyzeStatus("Analyzing acoustic signature locally...");
    try {
      const [decoded, compact, refInfo] = await Promise.all([
        decodeAudioDataUrl(audioDataUrl),
        extractCompactWavForAnalysis(audioDataUrl, 30).catch(() => null),
        analyzeReferenceAudio(audioDataUrl).catch(() => null),
      ]);

      const energyEst = estimateAudioEnergyOffline(decoded);
      const ac = compact?.acoustics;
      const refAnalysis = refInfo?.analysis;
      const speechSec = refAnalysis?.speechDurationSec ?? 0;
      const speechRatio = decoded.duration > 0 ? speechSec / decoded.duration : 0;
      const likelySpeech = speechSec >= 1.2 && !refAnalysis?.musicRiskWarning;

      let localTranscript = "";
      if (runLocalWhisper && speechSec >= 0.8) {
        setAnalyzeStatus("Running on-device Whisper ASR (zero API keys)...");
        try {
          const wRes = await transcribeAudioLocalClient(audioDataUrl, {
            languageHint: "auto",
          });
          localTranscript = (wRes.text || "").trim();
        } catch {
          localTranscript = "";
        }
      }

      setAnalyzeStatus("Building offline blueprint...");
      const cleanTitle = (fileName || "Uploaded Audio").replace(/\.[^.]+$/, "");
      const pitchHz = refAnalysis?.estimatedPitchHz || ac?.estimatedPitchHz || 0;
      const snrDb = refAnalysis?.snrDb ?? 20;
      const bpm = energyEst.estimatedBpm;
      const mood =
        energyEst.suggestedIntensity === "punchy"
          ? "High-Energy, Driving, Punchy"
          : energyEst.suggestedIntensity === "chill"
            ? "Warm, Intimate, Calm"
            : "Balanced, Rhythmic, Clear";

      const bgSuggestion = suggestBgMusicPromptOffline(
        localTranscript || cleanTitle,
        `${energyEst.suggestedStyle} ${mood}`
      );

      const category = likelySpeech
        ? speechRatio > 0.6
          ? "Voice / Narration"
          : "Speech + Ambient"
        : refAnalysis?.musicRiskWarning
          ? "Music / Mixed Media"
          : "Audio Clip";

      const cadence = ac
        ? `${ac.onsetRatePerSec.toFixed(1)} onsets/s · ${Math.round(ac.pauseRatio * 100)}% pauses · ~${pitchHz} Hz F0`
        : `${energyEst.suggestedIntensity} pacing · ${bpm} BPM groove`;

      const textures = [
        ac?.spectralBrightness || "Balanced",
        pitchHz > 0 ? `F0 ~${pitchHz} Hz` : "",
        `SNR ${snrDb} dB`,
        refAnalysis?.clippingRatio && refAnalysis.clippingRatio > 0.005
          ? "Light clipping detected"
          : "Clean headroom",
      ]
        .filter(Boolean)
        .join(" · ");

      const localAnalysis: AudioAnalysisResult = {
        title: cleanTitle,
        summary: localTranscript
          ? `On-device Whisper transcript captured alongside acoustic analysis (${decoded.duration.toFixed(1)}s, ${snrDb} dB SNR, ${bpm} BPM groove estimate).`
          : `Analyzed locally in browser (${decoded.duration.toFixed(1)}s, ${speechSec.toFixed(1)}s active voice, ${snrDb} dB SNR, ~${pitchHz} Hz pitch). Zero external APIs used.`,
        audioCategory: category,
        mood,
        energyLevel:
          energyEst.suggestedIntensity === "punchy"
            ? "High"
            : energyEst.suggestedIntensity === "chill"
              ? "Calm"
              : "Balanced",
        estimatedBpm: bpm,
        keyTextures: textures,
        speechCadence: cadence,
        recommendedBgMusicPrompt: bgSuggestion.prompt,
        recommendedDuckingDb: likelySpeech ? -14 : -10,
        tags: [
          category.toLowerCase().includes("voice") ? "voice" : "audio",
          energyEst.suggestedStyle,
          energyEst.suggestedIntensity,
          `${bpm}bpm`,
          ...(ac?.spectralBrightness ? [ac.spectralBrightness.toLowerCase()] : []),
        ],
      };

      // Compact 6-dim normalized acoustic vector for instant local cosine similarity search
      const acousticVector = ac
        ? [
            Math.min(1, (ac.estimatedPitchHz || 140) / 300),
            Math.min(1, (ac.rms || 0.1) * 4),
            Math.min(1, (ac.onsetRatePerSec || 2) / 5),
            Math.min(1, ac.pauseRatio || 0.2),
            Math.min(1, bpm / 160),
            Math.min(1, (ac.zcrHz || 1200) / 2500),
          ]
        : [];

      setTranscript(localTranscript);
      setAnalysis(localAnalysis);

      const newItem: LibraryItem = {
        id: `upload-${Date.now()}`,
        kind: "uploaded",
        trackRole: likelySpeech ? "voice" : "music",
        title: cleanTitle || "Analyzed Media",
        subtitle: `${localAnalysis.audioCategory} · ${localAnalysis.mood} · Local Analysis`,
        promptOrTranscript: localTranscript || localAnalysis.summary,
        tags: localAnalysis.tags,
        createdAt: Date.now(),
        durationSec: decoded.duration || durationSec,
        mimeType,
        hasAudio: true,
        bpm: localAnalysis.estimatedBpm,
        mood: localAnalysis.mood,
        analysis: localAnalysis,
        embedding: acousticVector,
      };

      await onAddLibraryItem(newItem, audioDataUrl);
      setSavedItem(newItem);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Local media analysis failed.");
    } finally {
      setIsAnalyzing(false);
      setAnalyzeStatus("");
    }
  };

  const copyTranscript = () => {
    if (!transcript) return;
    navigator.clipboard?.writeText(transcript);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-zinc-200 pb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-zinc-950">
            Analyze MP3 &amp; MP4 Files (100% On-Device)
          </h1>
          <p className="text-sm text-zinc-600 mt-1.5 max-w-2xl">
            Inspect reference pitch, SNR, tempo, cadence, and local Whisper transcription directly in your browser — zero cloud uploads or API keys.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => void toggleRecording()}
            className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              isRecording
                ? "bg-red-600 text-white border-red-600 hover:bg-red-700"
                : "bg-white text-zinc-800 border-zinc-200 hover:bg-zinc-50"
            }`}
          >
            {isRecording ? <Square className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            {isRecording ? `Stop Recording (${formatDuration(recordingSec)})` : "Record Mic"}
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            Choose MP3 / MP4
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,video/mp4,video/webm,video/quicktime,.mp3,.mp4,.wav,.m4a,.ogg,.webm,.mov"
            className="hidden"
            onChange={(e) => {
              void handleFileChange(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
      </div>

      {isRecording && (
        <div className="border border-red-200 bg-red-50 text-red-900 rounded-xl px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-2.5 rounded-full bg-red-600 animate-pulse shrink-0" />
            <span>
              Recording from microphone (<span className="font-mono tabular-nums">{formatDuration(recordingSec)}</span>) — speak normally, then click <strong>Stop Recording</strong>.
            </span>
          </div>
          <button
            type="button"
            onClick={() => void toggleRecording()}
            className="px-3 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors cursor-pointer"
          >
            Finish &amp; Load Clip
          </button>
        </div>
      )}

      {error && (
        <div className="border border-red-200 bg-red-50 text-red-800 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {!audioDataUrl ? (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleFileChange(e.dataTransfer.files?.[0]);
          }}
          className="border border-dashed border-zinc-300 bg-white rounded-xl p-12 text-center hover:border-zinc-400 transition-colors"
        >
          <div className="w-12 h-12 rounded-xl bg-zinc-100 text-zinc-700 flex items-center justify-center mx-auto mb-4">
            <AudioLines className="w-6 h-6" />
          </div>
          <h2 className="text-base font-semibold text-zinc-950">
            Drop an MP3, MP4, WAV, or M4A file here
          </h2>
          <p className="text-sm text-zinc-500 mt-1 max-w-md mx-auto">
            Measure acoustic quality, transcribe speech locally with Whisper ONNX, send the real recording straight to True Voice Clone, or generate a matching background bed.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => void toggleRecording()}
              className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border transition-colors cursor-pointer ${
                isRecording
                  ? "bg-red-600 text-white border-red-600 hover:bg-red-700"
                  : "bg-white text-zinc-800 border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              {isRecording ? <Square className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {isRecording ? `Stop (${formatDuration(recordingSec)})` : "Record Live Mic"}
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
            >
              Browse Media File
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-8 space-y-3">
              {isVideoFile ? (
                <div className="border border-zinc-200 bg-white rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between text-xs text-zinc-500">
                    <span className="font-semibold text-zinc-950 text-sm truncate">{fileName}</span>
                    <span>
                      {mimeType} {durationSec ? `· ${formatDuration(durationSec)}` : ""}
                    </span>
                  </div>
                  <video
                    src={audioDataUrl}
                    controls
                    className="w-full max-h-64 rounded-lg bg-zinc-950"
                  />
                </div>
              ) : (
                <WaveformPlayer
                  audioDataUrl={audioDataUrl}
                  title={fileName || "Uploaded Audio"}
                  meta={`${mimeType} · ${durationSec ? formatDuration(durationSec) : "Ready to analyze"}`}
                  downloadName={fileName || "audio.mp3"}
                />
              )}
            </div>

            <div className="lg:col-span-4 border border-zinc-200 bg-white rounded-xl p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-zinc-500">On-Device Analysis</div>
                <div className="text-sm font-semibold text-zinc-950 mt-0.5">
                  Inspect audio or clone this exact speaker
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs text-zinc-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={runLocalWhisper}
                  onChange={(e) => setRunLocalWhisper(e.target.checked)}
                />
                <span>Transcribe locally with Whisper ONNX</span>
              </label>
              <button
                type="button"
                disabled={isAnalyzing}
                onClick={handleAnalyze}
                className="w-full py-2.5 px-4 text-sm font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                {isAnalyzing ? analyzeStatus || "Analyzing..." : analysis ? "Re-Analyze File" : "Analyze File"}
              </button>
              <button
                type="button"
                onClick={() =>
                  onSendToTrueVoiceClone({
                    dataUrl: audioDataUrl,
                    mimeType,
                    fileName,
                    sourceLibraryItemId: savedItem?.id,
                    transcriptHint: transcript || undefined,
                  })
                }
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                <Mic className="w-4 h-4" />
                Clone Speaker (True AI)
              </button>
            </div>
          </div>

          {isAnalyzing && (
            <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4 animate-pulse">
              <div className="h-5 w-48 bg-zinc-200 rounded" />
              <div className="h-4 w-full bg-zinc-100 rounded" />
              <div className="h-4 w-3/4 bg-zinc-100 rounded" />
            </div>
          )}

          {analysis && !isAnalyzing && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-7 space-y-6">
                <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-5">
                  <div>
                    <div className="text-xs text-zinc-500">
                      {analysis.audioCategory} · {analysis.energyLevel} Energy ·{" "}
                      <span className="font-mono tabular-nums">{analysis.estimatedBpm} BPM</span>
                    </div>
                    <h2 className="text-xl font-semibold text-zinc-950 mt-1">{analysis.title}</h2>
                    <p className="text-sm text-zinc-600 mt-2 leading-relaxed">{analysis.summary}</p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-zinc-100">
                    <div>
                      <div className="text-xs text-zinc-500">Detected Mood</div>
                      <div className="text-sm font-medium text-zinc-900 mt-0.5">{analysis.mood}</div>
                    </div>
                    <div>
                      <div className="text-xs text-zinc-500">Recommended Ducking</div>
                      <div className="text-sm font-medium text-zinc-900 font-mono tabular-nums mt-0.5">
                        {analysis.recommendedDuckingDb} dB
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-zinc-500">Acoustic Profile</div>
                      <div className="text-sm text-zinc-800 mt-0.5">{analysis.keyTextures}</div>
                    </div>
                    <div>
                      <div className="text-xs text-zinc-500">Pacing &amp; Cadence</div>
                      <div className="text-sm text-zinc-800 mt-0.5">{analysis.speechCadence}</div>
                    </div>
                  </div>

                  {analysis.tags?.length > 0 && (
                    <div className="pt-4 border-t border-zinc-100 text-xs text-zinc-500">
                      Keywords: {analysis.tags.join(" · ")}
                    </div>
                  )}
                </div>

                <div className="border border-zinc-200 bg-white rounded-xl p-6">
                  <div className="flex items-center justify-between gap-4 mb-3">
                    <h3 className="text-sm font-semibold text-zinc-950">Local Whisper Transcript</h3>
                    {transcript && (
                      <button
                        type="button"
                        onClick={copyTranscript}
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600 hover:text-zinc-950 cursor-pointer"
                      >
                        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        {copied ? "Copied" : "Copy Text"}
                      </button>
                    )}
                  </div>
                  <p className="text-sm text-zinc-700 leading-relaxed whitespace-pre-wrap">
                    {transcript || "No speech transcript detected (or Whisper transcription skipped). You can still clone this speaker directly in True Voice Clone."}
                  </p>
                </div>
              </div>

              <div className="lg:col-span-5 space-y-4">
                <div className="border border-zinc-200 bg-white rounded-xl p-6 space-y-4">
                  <div>
                    <div className="text-xs font-medium text-orange-600">
                      Recommended Underscore Prompt
                    </div>
                    <h3 className="text-base font-semibold text-zinc-950 mt-1">
                      Tailored Background Music
                    </h3>
                  </div>

                  <p className="text-sm text-zinc-700 bg-zinc-50 border border-zinc-200 rounded-lg p-3.5 leading-relaxed">
                    {analysis.recommendedBgMusicPrompt}
                  </p>

                  <div className="space-y-2.5 pt-2">
                    <button
                      type="button"
                      onClick={() =>
                        onSendToMusic(analysis.recommendedBgMusicPrompt, analysis.estimatedBpm)
                      }
                      className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium text-white bg-zinc-950 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                    >
                      <Music className="w-4 h-4" />
                      Generate This BG Music
                    </button>

                    {savedItem && (
                      <>
                        <button
                          type="button"
                          onClick={() => onSearchWithItem(savedItem, audioDataUrl)}
                          className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium text-zinc-800 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                        >
                          <Search className="w-4 h-4" />
                          Smart Match Similar Audio
                        </button>
                        <button
                          type="button"
                          onClick={() => onSendToMixerVoice(savedItem.id)}
                          className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium text-zinc-800 border border-zinc-200 bg-white hover:bg-zinc-50 rounded-lg transition-colors cursor-pointer"
                        >
                          <Sliders className="w-4 h-4" />
                          Load as Foreground in Mixer
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
