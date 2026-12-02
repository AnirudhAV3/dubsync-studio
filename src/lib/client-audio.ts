import type { TranscriptSegment } from "@/lib/studio";

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

export interface WhisperChunk {
  text: string;
  timestamp: [number, number] | null;
}

export type TranscriptionModel = "fast" | "accurate";

export interface WhisperOutcome {
  chunks: WhisperChunk[];
  silenceSkipped: number;
  windows: number;
  ms: number;
  model: string;
}

export interface ProgressEvent {
  phase: "model" | "transcribing";
  percent: number;
  detail: string;
}

function makeAudioContext(sampleRate?: number): AudioContext {
  const Ctor = window.AudioContext || (window as AudioWindow).webkitAudioContext;
  if (!Ctor) throw new Error("This browser does not support Web Audio.");
  return sampleRate ? new Ctor({ sampleRate }) : new Ctor();
}

function audioBufferToMono16k(decoded: AudioBuffer): Float32Array {
  const channels = decoded.numberOfChannels;
  const mixed = new Float32Array(decoded.length);
  for (let channel = 0; channel < channels; channel += 1) {
    const data = decoded.getChannelData(channel);
    for (let i = 0; i < decoded.length; i += 1) mixed[i] += data[i] / channels;
  }
  const source = channels > 1 ? mixed : decoded.getChannelData(0);
  if (decoded.sampleRate === 16000) return new Float32Array(source);
  const targetLength = Math.max(1, Math.floor(decoded.duration * 16000));
  const output = new Float32Array(targetLength);
  const ratio = decoded.sampleRate / 16000;
  for (let i = 0; i < targetLength; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(source.length - 1, left + 1);
    const fraction = position - left;
    output[i] = source[left] * (1 - fraction) + source[right] * fraction;
  }
  return output;
}

/**
 * Decode the audio stream directly from a local video File. This avoids a
 * multi-hundred-MB upload and the server-side ffmpeg extraction entirely.
 * Chrome, Edge and Safari can decode the audio track of common MP4/MOV/WebM
 * containers through Web Audio; unsupported containers use the server fallback.
 */
export async function videoFileToMono16k(file: File): Promise<Float32Array> {
  let context: AudioContext | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const bytes = await file.arrayBuffer();
    try {
      context = makeAudioContext(16000);
    } catch {
      context = makeAudioContext();
    }
    const decoding = context.decodeAudioData(bytes);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Browser audio decoding timed out")), 45_000);
    });
    const decoded = await Promise.race([decoding, timeout]);
    return audioBufferToMono16k(decoded);
  } finally {
    if (timer) clearTimeout(timer);
    await context?.close().catch(() => undefined);
  }
}

export async function wavToMono16k(arrayBuffer: ArrayBuffer): Promise<Float32Array> {
  const context = makeAudioContext(16000);
  try {
    const decoded = await context.decodeAudioData(arrayBuffer.slice(0));
    return audioBufferToMono16k(decoded);
  } finally {
    await context.close().catch(() => undefined);
  }
}

/** Wrap cached mono PCM in a WAV for the optional cloud/analysis endpoints. */
export function encodeMono16kWav(samples: Float32Array): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return buffer;
}

export async function audioBlobDuration(blob: Blob): Promise<number> {
  const context = makeAudioContext();
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    return decoded.duration;
  } finally {
    await context.close().catch(() => undefined);
  }
}

export function base64ToAudioBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: "audio/mpeg" });
}

/** Local Whisper runner: chunked, cancellable, and continuously reporting progress. */
export function browserWhisper(
  samples: Float32Array,
  duration: number,
  onProgress: (event: ProgressEvent) => void,
  model: TranscriptionModel = "fast",
): { promise: Promise<WhisperOutcome>; cancel: () => void } {
  const worker = new Worker("/whisper-worker.js", { type: "module" });
  let settled = false;
  let resolveFn!: (value: WhisperOutcome) => void;
  let rejectFn!: (reason: Error) => void;
  const promise = new Promise<WhisperOutcome>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const finish = (error: Error | null, outcome?: WhisperOutcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    worker.terminate();
    if (error) rejectFn(error);
    else resolveFn(outcome ?? { chunks: [], silenceSkipped: 0, windows: 0, ms: 0, model: "local" });
  };

  const timer = setTimeout(() => finish(new Error("Transcription took too long. Try a shorter clip or paste the transcript.")), 900_000);

  worker.onmessage = (event: MessageEvent) => {
    const data = event.data || {};
    if (data.type === "progress") {
      onProgress({ phase: data.phase ?? "transcribing", percent: Number(data.percent) || 0, detail: String(data.detail || "") });
    } else if (data.type === "result") {
      onProgress({ phase: "transcribing", percent: 100, detail: "Building timed lines" });
      finish(null, {
        chunks: Array.isArray(data.chunks) ? data.chunks : [],
        silenceSkipped: Number(data.silenceSkipped) || 0,
        windows: Number(data.windows) || 0,
        ms: Number(data.ms) || 0,
        model: String(data.model || "local"),
      });
    } else if (data.type === "error") {
      finish(new Error(String(data.message || "Local transcription failed.")));
    }
  };
  worker.onerror = (event) => finish(new Error(event.message || "The local speech engine could not start."));

  const transferable = samples.buffer.slice(0) as ArrayBuffer;
  worker.postMessage({ type: "transcribe", audio: transferable, duration, model }, [transferable]);

  return { promise, cancel: () => { worker.postMessage({ type: "cancel" }); finish(new Error("Transcription cancelled.")); } };
}

export function chunksToSegments(chunks: WhisperChunk[], duration: number): TranscriptSegment[] {
  const safeDuration = Math.max(1, duration || 0);
  const segments: TranscriptSegment[] = [];
  chunks.forEach((chunk, index) => {
    const text = chunk.text.trim();
    if (!text) return;
    const start = Math.max(0, Math.min(safeDuration, Number(chunk.timestamp?.[0] ?? 0)));
    const rawEnd = Number(chunk.timestamp?.[1] ?? start + Math.max(0.8, text.split(/\s+/).length * 0.32));
    const end = Math.min(safeDuration, Math.max(start + 0.25, rawEnd));
    segments.push({ id: `asr-${index}-${segments.length}`, start: end > start ? start : Math.max(0, end - 0.3), end, text });
  });
  return segments.filter((segment) => segment.start < segment.end && segment.text);
}
