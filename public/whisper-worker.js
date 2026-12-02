import { env, pipeline } from "/vendor/transformers.min.js";

// Everything is served from this origin: no CDN, no Hugging Face round-trips.
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.remoteHost = `${self.location.origin}/`;
env.remotePathTemplate = "models/{model}/resolve/main/";
env.useBrowserCache = true;
// ORT reads wasmPaths as a STRING PREFIX (or {mjs, wasm}); filename-keyed objects
// are silently ignored, which would send the runtime back to a CDN and stall.
const onnxBackend = (env.backends.onnx ??= {});
const wasmConfig = (onnxBackend.wasm ??= {});
wasmConfig.wasmPaths = "/vendor/";
wasmConfig.proxy = false;
wasmConfig.numThreads = 1;

const MODELS = {
  fast: { id: "onnx-community/whisper-tiny.en", label: "Whisper Tiny · fast" },
  accurate: { id: "onnx-community/whisper-base.en", label: "Whisper Base · accurate" },
};
let activeModel = "fast";
const SAMPLE_RATE = 16000;
const WINDOW_SECONDS = 30;
const OVERLAP_SECONDS = 2;
const STEP_SECONDS = WINDOW_SECONDS - OVERLAP_SECONDS;

const transcriberPromises = new Map();
let cancelled = false;

function emitProgress(phase, percent, detail) {
  self.postMessage({ type: "progress", phase, percent: Math.max(0, Math.min(100, percent)), detail: detail ?? "" });
}

function rms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i];
  return Math.sqrt(sum / Math.max(1, frame.length));
}

function getTranscriber(modelKey = activeModel) {
  const config = MODELS[modelKey] ? modelKey : "fast";
  if (!transcriberPromises.has(config)) {
    const promise = pipeline("automatic-speech-recognition", MODELS[config].id, {
      device: "wasm",
      dtype: "q8",
      progress_callback: (event) => {
        if (event?.status === "progress" && typeof event.progress === "number") {
          const name = String(event.file || "").split("/").pop();
          emitProgress("model", 5 + event.progress * 0.55, `Loading ${MODELS[config].label}: ${name}`);
        }
      },
    }).catch((error) => {
      transcriberPromises.delete(config);
      throw error;
    });
    transcriberPromises.set(config, promise);
  }
  return transcriberPromises.get(config);
}

function dedupeAndMerge(rawChunks, duration) {
  const cleaned = [];
  for (const chunk of rawChunks) {
    const text = String(chunk.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    let start = Number(chunk.timestamp?.[0]);
    let end = Number(chunk.timestamp?.[1]);
    if (!Number.isFinite(start)) continue;
    if (!Number.isFinite(end) || end <= start) end = start + Math.max(0.6, text.split(" ").length * 0.34);
    start = Math.max(0, Math.min(duration, start));
    end = Math.max(start + 0.2, Math.min(duration, end));
    const previous = cleaned[cleaned.length - 1];
    if (previous && previous.text === text && start < previous.end + 0.3) continue;
    cleaned.push({ text, start, end });
  }

  // Merge short fragments into natural dubbing phrases without crossing long gaps.
  const merged = [];
  for (const item of cleaned) {
    const last = merged[merged.length - 1];
    if (
      last &&
      item.start - last.end <= 0.35 &&
      item.end - last.start <= 7 &&
      last.text.split(" ").length + item.text.split(" ").length <= 22
    ) {
      last.end = item.end;
      last.text = `${last.text} ${item.text}`.replace(/\s+/g, " ").trim();
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

async function transcribeInChunks(samples, duration) {
  const transcriber = await getTranscriber();
  const totalWindows = Math.max(1, Math.ceil(Math.max(duration - OVERLAP_SECONDS, 1) / STEP_SECONDS));
  const collected = [];
  let silenceSkipped = 0;
  const noiseFloor = rms(samples) * 0.08;

  for (let index = 0; index < totalWindows; index += 1) {
    if (cancelled) throw new Error("Transcription cancelled.");
    const windowStart = index * STEP_SECONDS;
    const sampleStart = Math.floor(windowStart * SAMPLE_RATE);
    if (sampleStart >= samples.length) break;
    const sampleEnd = Math.min(samples.length, Math.floor((windowStart + WINDOW_SECONDS) * SAMPLE_RATE));
    const frame = samples.subarray(sampleStart, sampleEnd);

    // Skip silent passages entirely — the single biggest speed win for narration.
    if (frame.length > SAMPLE_RATE * 0.5 && rms(frame) < Math.max(0.0015, noiseFloor)) {
      silenceSkipped += 1;
      emitProgress("transcribing", 38 + ((index + 1) / totalWindows) * 60, `Skipped silent section at ${windowStart.toFixed(0)}s`);
      continue;
    }

    emitProgress(
      "transcribing",
      38 + (index / totalWindows) * 60,
      `Listening ${windowStart.toFixed(0)}s – ${(windowStart + WINDOW_SECONDS).toFixed(0)}s of ${duration.toFixed(0)}s`,
    );

    const padded = new Float32Array(Math.max(frame.length, SAMPLE_RATE));
    padded.set(frame);
    // whisper-base.en is English-only: passing `language` or `task` makes
    // transformers.js throw, so they must be omitted entirely.
    const result = await transcriber(padded, {
      chunk_length_s: WINDOW_SECONDS,
      stride_length_s: OVERLAP_SECONDS,
      return_timestamps: true,
    });

    for (const chunk of result?.chunks || []) {
      const start = Number(chunk?.timestamp?.[0]);
      if (!Number.isFinite(start)) continue;
      // Drop the overlap region on every window after the first to avoid duplicates.
      if (index > 0 && start < OVERLAP_SECONDS - 0.4) continue;
      const end = Number(chunk?.timestamp?.[1]);
      collected.push({
        text: String(chunk?.text || "").trim(),
        timestamp: [
          Math.min(duration, windowStart + start),
          Math.min(duration, windowStart + (Number.isFinite(end) && end > start ? end : start + 1)),
        ],
      });
    }
    emitProgress(
      "transcribing",
      38 + ((index + 1) / totalWindows) * 60,
      `Transcribed ${windowStart.toFixed(0)}s – ${Math.min(duration, windowStart + WINDOW_SECONDS).toFixed(0)}s`,
    );
  }

  return { chunks: dedupeAndMerge(collected, duration), silenceSkipped, windows: totalWindows };
}

self.onmessage = async (event) => {
  const message = event.data || {};
  if (message.type === "cancel") {
    cancelled = true;
    return;
  }
  if (message.type === "warmup") {
    try {
      activeModel = message.model === "accurate" ? "accurate" : "fast";
      await getTranscriber(activeModel);
      self.postMessage({ type: "ready" });
    } catch (error) {
      self.postMessage({ type: "error", message: error?.message || "Could not load the local speech model." });
    }
    return;
  }
  if (message.type === "transcribe") {
    cancelled = false;
    activeModel = message.model === "accurate" ? "accurate" : "fast";
    const started = performance.now();
    try {
      const samples = new Float32Array(message.audio);
      const duration = Math.max(0.5, Number(message.duration) || samples.length / SAMPLE_RATE);
      emitProgress("model", 2, `Starting ${MODELS[activeModel].label} locally`);
      const result = await transcribeInChunks(samples, duration);
      self.postMessage({
        type: "result",
        chunks: result.chunks,
        silenceSkipped: result.silenceSkipped,
        windows: result.windows,
        ms: Math.round(performance.now() - started),
        model: MODELS[activeModel].label,
      });
    } catch (error) {
      self.postMessage({
        type: "error",
        message: error?.message || "Local transcription failed. Paste the transcript instead.",
      });
    }
  }
};
