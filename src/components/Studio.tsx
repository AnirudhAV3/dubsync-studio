"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from "react";
import {
  LANGUAGES,
  chooseSpeakingRate,
  computeDubWindows,
  formatBytes,
  formatClock,
  languageName,
  languageSelectionLabel,
  parseManualTranscript,
  targetLanguagesFor,
  type DubSegment,
  type LanguageCode,
  type LanguageSelection,
  type RenderPlan,
  type TranscriptSegment,
} from "@/lib/studio";
import { VOICE_PROFILES, getVoiceProfile, type VoiceId } from "@/lib/voices";
import {
  audioBlobDuration,
  base64ToAudioBlob,
  browserWhisper,
  chunksToSegments,
  encodeMono16kWav,
  videoFileToMono16k,
  wavToMono16k,
  type TranscriptionModel,
} from "@/lib/client-audio";

type ProviderInfo = { id: string; label: string; available: boolean; real: boolean; note: string };
type Capabilities = {
  openai: boolean;
  browserWhisper: boolean;
  audioDecode: string;
  providers: ProviderInfo[];
  realVoiceActive: boolean;
  activeVoiceProvider: string;
};
type Phase = { label: string; detail: string; target: number } | null;
type SourceMode = "browser" | "cloud" | "manual";
type CompletedLine = { start: number; end: number; english: string; translated: string; fit: number };
type RecentProject = { id: number; fileName: string; language: string; duration: number; segmentCount: number; createdAt: string };

type DubOutput = {
  id: string;
  videoId: string;
  sourceFileName: string;
  name: string;
  size: number;
  ms: number;
  duration: number;
  lines: number;
  voice: string;
  language: LanguageCode;
  playUrl: string;
  downloadUrl: string;
  converted: boolean;
  pace: number;
  completedLines: CompletedLine[];
  warning: string | null;
};

type QueueStatus = "queued" | "working" | "done" | "error";

type QueuedVideo = {
  id: string;
  file: File;
  fileKey: string;
  previewUrl: string;
  duration: number;
  durationProbed: boolean;
  status: QueueStatus;
  stepLabel: string;
  error: string | null;
  storedVideoId: string | null;
  completedSignature: string | null;
  outputs: DubOutput[];
};

const VIDEO_CHUNK_BYTES = 4 * 1024 * 1024;
const SERVER_AUDIO_CHUNK_SECONDS = 60;
const MAX_VIDEO_BYTES = 250 * 1024 * 1024;

function makeClientId(prefix = "q"): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return `${prefix}-${c.randomUUID()}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function responseError(response: Response, fallback: string): Promise<Error> {
  if (response.status === 413) {
    return new Error("The server rejected a video upload request as too large. Uploads are sent in smaller chunks; retry Generate and keep videos under 250 MB.");
  }
  try {
    const data = (await response.json()) as { error?: string };
    return new Error(data.error || `${fallback} (${response.status})`);
  } catch {
    return new Error(`${fallback} (${response.status})`);
  }
}

async function postForm<T>(url: string, form: FormData, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { method: "POST", body: form, signal });
  if (!response.ok) throw await responseError(response, "Request failed");
  return (await response.json()) as T;
}

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw await responseError(response, "Request failed");
  return (await response.json()) as T;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface RenderOutcome {
  jobId: string;
  size: number;
  renderMs: number;
  outputDuration: number;
  silentWindows: number;
  converted: boolean;
}

/**
 * Starts the render as a background job and follows its real progress.
 * When the job finishes, the page streams and downloads straight from disk.
 */
async function renderWithProgress(
  form: FormData,
  signal: AbortSignal,
  onPhase: (jobPercent: number, detail: string) => void,
): Promise<RenderOutcome> {
  onPhase(1, "Sending the voice track");
  const startResponse = await fetch("/api/render", { method: "POST", body: form, signal });
  const startData = (await startResponse.json().catch(() => ({}))) as { jobId?: string; error?: string };
  if (!startResponse.ok || !startData.jobId) {
    throw new Error(startData.error || `Rendering could not start (${startResponse.status}).`);
  }
  const jobId = startData.jobId;
  const started = Date.now();
  let failures = 0;

  for (;;) {
    if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (Date.now() - started > 60 * 60 * 1000) throw new Error("Rendering took longer than an hour. Please try a shorter video.");

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let response: Response;
    try {
      response = await fetch(`/api/render/status?job=${jobId}`, { cache: "no-store", signal: controller.signal });
    } catch {
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      failures += 1;
      if (failures >= 10) throw new Error("Lost contact with the server while rendering. Check your connection and press Generate again.");
      onPhase(-1, "Reconnecting to the server…");
      continue;
    } finally {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }

    if (response.status === 404) {
      throw new Error("The server restarted during rendering, so this job was lost. Please press Generate again.");
    }
    if (!response.ok) {
      failures += 1;
      if (failures >= 10) throw new Error(`The server kept returning an error (${response.status}) while rendering. Please press Generate again.`);
      continue;
    }
    failures = 0;

    const status = (await response.json()) as {
      state: "queued" | "working" | "done" | "error";
      percent: number;
      detail: string;
      error?: string | null;
      size?: number | null;
      meta?: Record<string, string>;
      idleSeconds?: number;
    };
    if (status.state === "error") throw new Error(status.error || "Rendering failed.");
    if (status.state === "done") {
      const meta = status.meta ?? {};
      const outDuration = Number(meta["X-Output-Duration"] || 0);
      const silentWindows = Number(meta["X-Silent-Windows"] || 0);
      return {
        jobId,
        size: Number(status.size) || 0,
        renderMs: Number(meta["X-Render-Ms"] || Date.now() - started),
        outputDuration: Number.isFinite(outDuration) && outDuration > 0 ? outDuration : 0,
        silentWindows: Number.isFinite(silentWindows) ? silentWindows : 0,
        converted: meta["X-Video-Mode"] === "converted",
      };
    }
    if ((status.idleSeconds ?? 0) > 300) {
      throw new Error(`Rendering stopped responding during "${status.detail}". Please press Generate again.`);
    }
    onPhase(status.percent, status.detail || "Rendering");
  }
}

function SectionHeading({ number, title, detail, right }: { number: string; title: string; detail: string; right?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-lime-200/20 bg-lime-200/10 text-sm font-bold text-lime-200">{number}</div>
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-white sm:text-xl">{title}</h2>
          <p className="mt-0.5 max-w-2xl text-sm leading-relaxed text-slate-400">{detail}</p>
        </div>
      </div>
      {right}
    </div>
  );
}

function Stat({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="rounded-xl border border-white/8 bg-slate-950/35 px-3 py-3">
      <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">{label}</div>
      <div className={`mt-1 truncate text-sm font-semibold tnum ${accent ?? "text-slate-100"}`}>{value}</div>
    </div>
  );
}

export default function Studio() {
  const [queue, setQueue] = useState<QueuedVideo[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [activeOutputId, setActiveOutputId] = useState<string | null>(null);
  const [languageChoice, setLanguageChoice] = useState<LanguageSelection>("te");
  const [voiceId, setVoiceId] = useState<VoiceId>("young-male");
  const [predecodeState, setPredecodeState] = useState<{ videoId: string; ms: number; ready: boolean } | null>(null);
  const [phase, setPhase] = useState<Phase>(null);
  const [percent, setPercent] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const [providerKey, setProviderKey] = useState("");
  const [providerChoice, setProviderChoice] = useState<"google" | "elevenlabs" | "openai">("google");
  const [savingKey, setSavingKey] = useState(false);
  const [keyMessage, setKeyMessage] = useState<string | null>(null);
  const [previewingLang, setPreviewingLang] = useState<LanguageCode | null>(null);
  const [previewNote, setPreviewNote] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [projects, setProjects] = useState<RecentProject[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [manualText, setManualText] = useState("");
  const [downloadingAll, setDownloadingAll] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queueRef = useRef<QueuedVideo[]>([]);
  const predecodedRef = useRef<{ videoId: string; samples: Float32Array | null; promise: Promise<Float32Array | null> } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runStartRef = useRef<number | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    return () => {
      queueRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    };
  }, []);

  const selectedVoice = getVoiceProfile(voiceId);
  const targetLanguages = useMemo(() => targetLanguagesFor(languageChoice), [languageChoice]);
  const runSignature = `${languageChoice}|${voiceId}`;
  const busy = phase !== null;

  const selectedSource = useMemo(
    () => queue.find((item) => item.id === selectedSourceId) ?? queue[0] ?? null,
    [queue, selectedSourceId],
  );

  const allOutputs = useMemo(() => queue.flatMap((item) => item.outputs), [queue]);
  const activeOutput = useMemo(
    () => allOutputs.find((out) => out.id === activeOutputId) ?? allOutputs[0] ?? null,
    [allOutputs, activeOutputId],
  );

  const pendingForCurrentSignature = useMemo(
    () => queue.filter((item) => item.completedSignature !== runSignature || item.status === "error"),
    [queue, runSignature],
  );

  const totalDuration = useMemo(
    () => queue.reduce((sum, item) => sum + (item.duration > 0 ? item.duration : 0), 0),
    [queue],
  );

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch("/api/capabilities", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/projects", { cache: "no-store" }).then((r) => (r.ok ? r.json() : { projects: [] })),
    ])
      .then(([caps, history]) => {
        if (!alive) return;
        if (caps) setCapabilities(caps as Capabilities);
        setProjects(Array.isArray(history?.projects) ? history.projects : []);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // Pre-decode ONLY the first pending video in the background so RAM stays flat even with 10+ videos queued.
  const firstCandidateId = pendingForCurrentSignature[0]?.id ?? queue[0]?.id ?? null;
  useEffect(() => {
    if (!firstCandidateId) {
      predecodedRef.current = null;
      setPredecodeState(null);
      return;
    }
    if (predecodedRef.current?.videoId === firstCandidateId) return;
    const target = queueRef.current.find((item) => item.id === firstCandidateId);
    if (!target) return;

    const started = performance.now();
    setPredecodeState({ videoId: target.id, ms: 0, ready: false });
    const promise = videoFileToMono16k(target.file)
      .then((samples) => {
        if (predecodedRef.current?.videoId === target.id) {
          predecodedRef.current.samples = samples;
          setPredecodeState({ videoId: target.id, ms: Math.round(performance.now() - started), ready: true });
        }
        return samples;
      })
      .catch(() => {
        if (predecodedRef.current?.videoId === target.id) {
          setPredecodeState({ videoId: target.id, ms: -1, ready: false });
        }
        return null;
      });
    predecodedRef.current = { videoId: target.id, samples: null, promise };
  }, [firstCandidateId]);

  // Smoothly ease progress toward current target without ever inventing progress past it.
  useEffect(() => {
    if (!phase) {
      runStartRef.current = null;
      return;
    }
    if (runStartRef.current === null) runStartRef.current = performance.now();
    let frame = 0;
    let last = performance.now();
    const started = runStartRef.current;
    const tick = (now: number) => {
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      setElapsed((now - started) / 1000);
      setPercent((prev) => {
        const target = Math.min(99, phase.target);
        if (prev >= target) return prev;
        return Math.min(target, prev + (target - prev) * Math.min(1, dt * 4.5));
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [phase]);

  async function loadProjects() {
    try {
      const response = await fetch("/api/projects", { cache: "no-store" });
      if (response.ok) {
        const data = (await response.json()) as { projects?: RecentProject[] };
        setProjects(data.projects ?? []);
      }
    } catch {
      // History is supplementary.
    }
  }

  function updateQueueItem(videoId: string, updater: (item: QueuedVideo) => QueuedVideo) {
    setQueue((previous) => previous.map((item) => (item.id === videoId ? updater(item) : item)));
  }

  function probeVideoDuration(videoId: string, previewUrl: string) {
    const probe = document.createElement("video");
    probe.preload = "metadata";
    probe.src = previewUrl;
    const finish = (seconds: number) => {
      const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      updateQueueItem(videoId, (item) => ({
        ...item,
        duration: safe || item.duration,
        durationProbed: true,
      }));
      probe.removeAttribute("src");
      probe.load();
    };
    probe.onloadedmetadata = () => {
      if (Number.isFinite(probe.duration) && probe.duration > 0) {
        finish(probe.duration);
      } else {
        probe.ontimeupdate = () => {
          probe.ontimeupdate = null;
          finish(probe.duration);
        };
        try {
          probe.currentTime = 1e101;
        } catch {
          finish(0);
        }
      }
    };
    probe.onerror = () => finish(0);
  }

  function addFiles(fileList: File[]) {
    if (!fileList.length) return;
    setError(null);
    setNotice(null);

    const existingKeys = new Set(queueRef.current.map((item) => item.fileKey));
    const added: QueuedVideo[] = [];
    const skippedReasons: string[] = [];
    let duplicateCount = 0;

    for (const file of fileList) {
      const allowed = /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(file.name) || file.type.startsWith("video/");
      if (!allowed) {
        skippedReasons.push(`"${file.name}" is not a supported video file`);
        continue;
      }
      if (file.size > MAX_VIDEO_BYTES) {
        skippedReasons.push(`"${file.name}" exceeds the 250 MB limit`);
        continue;
      }
      const key = `${file.name}|${file.size}|${file.lastModified}`;
      if (existingKeys.has(key)) {
        duplicateCount += 1;
        continue;
      }
      existingKeys.add(key);
      const id = makeClientId("vid");
      const previewUrl = URL.createObjectURL(file);
      added.push({
        id,
        file,
        fileKey: key,
        previewUrl,
        duration: 0,
        durationProbed: false,
        status: "queued",
        stepLabel: "Queued",
        error: null,
        storedVideoId: null,
        completedSignature: null,
        outputs: [],
      });
    }

    if (added.length) {
      setQueue((previous) => [...previous, ...added]);
      if (!selectedSourceId) setSelectedSourceId(added[0].id);
      added.forEach((item) => probeVideoDuration(item.id, item.previewUrl));
      if (added.length > 1) {
        setNotice(`Added ${added.length} videos to the queue. They will convert one by one when you press Generate.`);
      } else if (duplicateCount > 0) {
        setNotice(`Added "${added[0].file.name}" (${duplicateCount} duplicate skipped).`);
      }
    } else if (duplicateCount > 0 && !skippedReasons.length) {
      setNotice(duplicateCount === 1 ? "That video is already in your queue." : "Those videos are already in your queue.");
    }

    if (skippedReasons.length) {
      setError(`Skipped ${skippedReasons.length} file(s): ${skippedReasons.slice(0, 2).join("; ")}.`);
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length) addFiles(files);
    event.target.value = "";
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragActive(false);
    const files = event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
    if (files.length) addFiles(files);
  }

  function removeVideo(videoId: string) {
    if (busy) return;
    setQueue((previous) => {
      const target = previous.find((item) => item.id === videoId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      const remaining = previous.filter((item) => item.id !== videoId);
      if (selectedSourceId === videoId) setSelectedSourceId(remaining[0]?.id ?? null);
      return remaining;
    });
    if (predecodedRef.current?.videoId === videoId) {
      predecodedRef.current = null;
      setPredecodeState(null);
    }
  }

  function moveVideo(videoId: string, direction: -1 | 1) {
    if (busy) return;
    setQueue((previous) => {
      const index = previous.findIndex((item) => item.id === videoId);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= previous.length) return previous;
      const copy = [...previous];
      const [moved] = copy.splice(index, 1);
      copy.splice(nextIndex, 0, moved);
      return copy;
    });
  }

  function clearQueue() {
    if (busy) return;
    queue.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    setQueue([]);
    setSelectedSourceId(null);
    setActiveOutputId(null);
    predecodedRef.current = null;
    setPredecodeState(null);
    setError(null);
    setNotice("Cleared video queue.");
  }

  function cancelWork() {
    abortRef.current?.abort();
    cancelRef.current?.();
    abortRef.current = null;
    cancelRef.current = null;
    setPhase(null);
    setPercent(0);
    setQueue((previous) =>
      previous.map((item) =>
        item.status === "working" ? { ...item, status: "queued", stepLabel: "Stopped · ready to retry" } : item,
      ),
    );
    setNotice("Cancelled.");
  }

  async function extractOnServer(videoId: string, duration: number, signal?: AbortSignal): Promise<Float32Array> {
    const audioChunks: Float32Array[] = [];
    let offset = 0;
    try {
      while (duration <= 0 || offset < duration - 0.05) {
        if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
        const chunkDuration = duration > 0 ? Math.min(SERVER_AUDIO_CHUNK_SECONDS, duration - offset) : SERVER_AUDIO_CHUNK_SECONDS;
        const form = new FormData();
        form.append("videoId", videoId);
        form.append("startSeconds", String(offset));
        form.append("durationSeconds", String(chunkDuration));

        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 60_000);
        const abort = () => controller.abort();
        signal?.addEventListener("abort", abort, { once: true });
        try {
          const response = await fetch("/api/extract-audio", { method: "POST", body: form, signal: controller.signal });
          if (response.status === 204) break;
          if (!response.ok) throw await responseError(response, "Could not extract audio");
          const samples = await wavToMono16k(await response.arrayBuffer());
          if (!samples.length) break;
          audioChunks.push(samples);
          offset += samples.length / 16000;
          if (samples.length < chunkDuration * 16000 - 1600) break;
        } finally {
          window.clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        }
      }
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") {
        throw new Error(signal?.aborted ? "Cancelled." : "Audio extraction timed out after 60 seconds. Try an MP4 (H.264/AAC) file.");
      }
      throw caught;
    }

    const totalSamples = audioChunks.reduce((total, samples) => total + samples.length, 0);
    if (!totalSamples) throw new Error("The uploaded video does not contain a usable audio track.");
    const combined = new Float32Array(totalSamples);
    let writeOffset = 0;
    for (const samples of audioChunks) {
      combined.set(samples, writeOffset);
      writeOffset += samples.length;
    }
    return combined;
  }

  async function decodeSamplesForItem(
    item: QueuedVideo,
    signal: AbortSignal,
    onUploadProgress: (ratio: number, detail: string) => void,
  ): Promise<Float32Array> {
    if (predecodedRef.current?.videoId === item.id) {
      if (predecodedRef.current.samples) return predecodedRef.current.samples;
      const awaited = await predecodedRef.current.promise;
      if (awaited) return awaited;
    }
    const direct = await videoFileToMono16k(item.file).catch(() => null);
    if (direct) return direct;
    const storedId = await ensureStoredVideoForItem(item, signal, onUploadProgress);
    return extractOnServer(storedId, item.duration, signal);
  }

  async function ensureStoredVideoForItem(
    item: QueuedVideo,
    signal: AbortSignal,
    onProgress: (ratio: number, detail: string) => void,
  ): Promise<string> {
    if (item.storedVideoId) return item.storedVideoId;
    try {
      const checkForm = new FormData();
      checkForm.append("action", "check");
      checkForm.append("key", item.fileKey);
      const check = await postForm<{ stored: boolean; id: string | null }>("/api/video", checkForm, signal);
      if (check.stored && check.id) {
        updateQueueItem(item.id, (prev) => ({ ...prev, storedVideoId: check.id }));
        return check.id;
      }
    } catch {
      // Proceed to fresh chunked upload.
    }

    const id = makeClientId("store").replace(/[^a-zA-Z0-9_-]/g, "");
    const total = Math.max(1, Math.ceil(item.file.size / VIDEO_CHUNK_BYTES));
    for (let index = 0; index < total; index += 1) {
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      const form = new FormData();
      form.append("action", "chunk");
      form.append("id", id);
      form.append("index", String(index));
      form.append("total", String(total));
      form.append("name", item.file.name);
      form.append(
        "chunk",
        item.file.slice(index * VIDEO_CHUNK_BYTES, Math.min(item.file.size, (index + 1) * VIDEO_CHUNK_BYTES)),
        `part-${index}.bin`,
      );
      await postForm("/api/video", form, signal);
      onProgress((index + 1) / total, `Uploading chunk ${index + 1} / ${total} · 4 MB each`);
    }
    const doneForm = new FormData();
    doneForm.append("action", "finalize");
    doneForm.append("id", id);
    doneForm.append("total", String(total));
    doneForm.append("name", item.file.name);
    doneForm.append("key", item.fileKey);
    await postForm("/api/video", doneForm, signal);
    updateQueueItem(item.id, (prev) => ({ ...prev, storedVideoId: id }));
    return id;
  }

  async function transcribeSamples(
    samples: Float32Array,
    videoDuration: number,
    signal: AbortSignal,
    reportSubStage: (fraction: number, label: string, detail: string) => void,
  ): Promise<{ segments: TranscriptSegment[]; sourceMode: "browser" | "cloud" }> {
    let cloudError: string | null = null;
    if (capabilities?.openai) {
      reportSubStage(0.35, "Transcribing English narration", "Cloud Whisper · word-accurate timestamps");
      try {
        const wav = encodeMono16kWav(samples);
        const form = new FormData();
        form.append("audio", new Blob([wav], { type: "audio/wav" }), "audio.wav");
        form.append("duration", String(videoDuration));
        const response = await fetch("/api/transcribe", { method: "POST", body: form, signal });
        if (!response.ok) throw await responseError(response, "Cloud transcription failed");
        const data = (await response.json()) as { segments?: TranscriptSegment[] };
        const segments = (data.segments ?? []).map((segment, index) => ({ ...segment, id: `cloud-${index}` }));
        if (segments.length) return { segments, sourceMode: "cloud" };
        cloudError = "Cloud transcription returned no timed speech.";
      } catch (error) {
        if (signal.aborted) throw error;
        cloudError = error instanceof Error ? error.message : "Cloud transcription failed.";
      }

      const detail = /returned 401\b/.test(cloudError)
        ? "OpenAI rejected its API key · switching to local Whisper"
        : "Cloud transcription unavailable · switching to local Whisper";
      reportSubStage(0.35, "Falling back to local transcription", detail);
    }

    const runModel = async (model: TranscriptionModel): Promise<TranscriptSegment[]> => {
      const runner = browserWhisper(
        samples,
        videoDuration,
        (event) => {
          const frac = event.phase === "model" ? (event.percent / 100) * 0.25 : 0.25 + (event.percent / 100) * 0.72;
          reportSubStage(
            frac,
            event.phase === "model" ? "Loading local speech engine" : "Transcribing English narration",
            event.detail || (model === "fast" ? "Whisper Tiny · fast local mode" : "Whisper Base · accuracy fallback"),
          );
        },
        model,
      );
      cancelRef.current = () => runner.cancel();
      const outcome = await runner.promise;
      cancelRef.current = null;
      return chunksToSegments(outcome.chunks, videoDuration);
    };

    let found: TranscriptSegment[] = [];
    try {
      found = await runModel("fast");
    } catch (error) {
      if (signal.aborted) throw error;
    }
    if (!found.length) {
      reportSubStage(0.75, "Retrying with accurate speech model", "Fast mode found no speech · trying Whisper Base");
      try {
        found = await runModel("accurate");
      } catch (error) {
        if (signal.aborted) throw error;
        if (cloudError) {
          const localMessage = error instanceof Error ? error.message : "Local Whisper failed.";
          throw new Error(`${cloudError}. Local Whisper fallback also failed: ${localMessage}`);
        }
        throw error;
      }
    }
    return { segments: found, sourceMode: "browser" };
  }

  async function produceLanguageDubForVideo(params: {
    item: QueuedVideo;
    videoDuration: number;
    storedId: string;
    base: TranscriptSegment[];
    targetLang: LanguageCode;
    sourceMode: SourceMode;
    signal: AbortSignal;
    reportLangProgress: (fraction: number, label: string, detail: string) => void;
  }): Promise<DubOutput> {
    const { item, videoDuration, storedId, base, targetLang, sourceMode, signal, reportLangProgress } = params;
    const total = base.length;
    const langLabel = languageName(targetLang);
    let engine = "keyless";
    const translations: string[] = [];

    const budgets = base.map((segment, index) => {
      const previousEnd = index > 0 ? base[index - 1].end : 0;
      const nextStart = index < base.length - 1 ? base[index + 1].start : videoDuration;
      const room = Math.max(0.8, Math.min(nextStart, videoDuration) - Math.max(segment.start, previousEnd));
      return Math.round(room * 10) / 10;
    });

    reportLangProgress(0.04, `Translating into ${langLabel}`, `0 / ${total} lines`);
    for (const batch of chunk(base.map((segment) => segment.text), 6)) {
      const offset = translations.length;
      const result = await postJson<{ translations: string[]; engine: string }>(
        "/api/translate",
        { texts: batch, language: targetLang, budgets: budgets.slice(offset, offset + batch.length) },
        signal,
      );
      translations.push(...result.translations);
      engine = result.engine;
      const doneCount = Math.min(total, translations.length);
      reportLangProgress(0.04 + (doneCount / total) * 0.24, `Translating into ${langLabel}`, `${doneCount} / ${total} lines`);
    }
    if (translations.length !== total) throw new Error(`${langLabel} translation returned the wrong number of lines.`);

    const totalChars = translations.reduce((sum, line) => sum + Array.from(line).length, 0);
    const speechRoom = Math.max(1, videoDuration - 0.4 - 0.1 * Math.max(0, base.length - 1));
    const paceChoice = chooseSpeakingRate(targetLang, totalChars, speechRoom, videoDuration);

    reportLangProgress(
      0.3,
      `Generating ${selectedVoice.name} · ${langLabel}`,
      `0 / ${total} clips · ${paceChoice.reason}`,
    );

    const blobs: Blob[] = [];
    const measured: number[] = [];
    let voiceEngine: string | null = null;
    let mixedEngines = false;

    for (const batch of chunk(translations, 4)) {
      const requestBatch = () =>
        postJson<{ clips: string[]; durations?: number[]; engine: string }>(
          "/api/speech",
          { texts: batch, language: targetLang, voice: voiceId, ratePercent: paceChoice.ratePercent },
          signal,
        );
      let result = await requestBatch();
      for (let retry = 0; retry < 2 && voiceEngine && result.engine !== voiceEngine; retry += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        result = await requestBatch();
      }
      if (!voiceEngine) voiceEngine = result.engine;
      else if (result.engine !== voiceEngine) mixedEngines = true;

      result.clips.forEach((clip, index) => {
        blobs.push(base64ToAudioBlob(clip));
        measured.push(Number(result.durations?.[index]) || 0);
      });
      engine = result.engine;
      reportLangProgress(
        0.3 + (blobs.length / total) * 0.34,
        `Generating ${selectedVoice.name} · ${langLabel}`,
        `${blobs.length} / ${total} clips · ${paceChoice.reason}`,
      );
    }
    if (blobs.length !== total) throw new Error(`${langLabel} voice generation returned the wrong number of clips.`);

    reportLangProgress(0.66, `Syncing ${langLabel} voice`, `Fitting ${total} lines to ${formatClock(videoDuration)}`);
    const durations = await Promise.all(
      measured.map((value, index) => (value > 0.05 ? Promise.resolve(value) : audioBlobDuration(blobs[index]).catch(() => 1.4))),
    );
    const fitted: DubSegment[] = computeDubWindows(
      base.map((segment, index) => ({
        ...segment,
        translation: translations[index] ?? segment.text,
        clipDuration: durations[index] ?? 1.4,
      })),
      videoDuration,
      "natural",
    ).map((segment, index) => ({ ...segment, clipBlob: blobs[index] }));

    const plan: RenderPlan = {
      duration: videoDuration,
      language: targetLang,
      voiceVolume: 1,
      musicVolume: 0,
      musicPreset: "none",
      ducking: false,
      segments: fitted.map((segment) => ({
        start: segment.start,
        end: segment.end,
        windowStart: segment.windowStart,
        windowEnd: segment.windowEnd,
        english: segment.text,
        translated: segment.translation,
        clipDuration: segment.clipDuration,
        fit: segment.fit,
      })),
    };

    const form = new FormData();
    if (storedId) {
      form.append("videoStoreId", storedId);
    } else {
      form.append("video", item.file);
    }
    form.append("plan", JSON.stringify(plan));
    form.append("clipCount", String(fitted.length));
    fitted.forEach((segment, index) => {
      if (segment.clipBlob) form.append(`clip_${index}`, segment.clipBlob, `voice-${index}.mp3`);
    });
    form.append("sourceMode", sourceMode);
    form.append("engine", engine);
    form.append("voice", voiceId);

    const rendered = await renderWithProgress(form, signal, (jobPercent, detail) => {
      const frac = jobPercent < 0 ? -1 : 0.68 + (jobPercent / 100) * 0.31;
      reportLangProgress(frac, `Building ${langLabel} video`, detail);
    });

    const baseName = item.file.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9-_ ]/g, "").trim().replace(/\s+/g, "-") || "video";
    const langSlug = targetLang === "te" ? "telugu" : "hindi";
    const finalDuration = rendered.outputDuration > 0 ? rendered.outputDuration : videoDuration;
    const avgPace = fitted.length ? fitted.reduce((sum, segment) => sum + segment.fit, 0) / fitted.length : 1;
    const resultLink = `/api/download?job=${rendered.jobId}`;

    let warning: string | null = null;
    if (mixedEngines) {
      warning = "A few lines used the fallback voice because the neural service briefly hiccuped.";
    } else if (voiceEngine === "keyless") {
      warning = "Used basic fallback voice because the neural service was unreachable.";
    } else if (rendered.silentWindows > 0) {
      warning = `${rendered.silentWindows} of ${fitted.length} lines came back quiet.`;
    }

    return {
      id: `${item.id}-${targetLang}-${rendered.jobId}`,
      videoId: item.id,
      sourceFileName: item.file.name,
      name: `${baseName}-${langSlug}-${voiceId}.mp4`,
      size: rendered.size,
      ms: rendered.renderMs,
      duration: finalDuration,
      lines: fitted.length,
      voice: selectedVoice.name,
      language: targetLang,
      playUrl: resultLink,
      downloadUrl: `${resultLink}&download=1`,
      converted: rendered.converted,
      pace: avgPace,
      completedLines: fitted.map((segment) => ({
        start: segment.start,
        end: segment.end,
        english: segment.text,
        translated: segment.translation,
        fit: segment.fit,
      })),
      warning,
    };
  }

  async function runQueue(videosToProcess: QueuedVideo[], manualOverride?: string) {
    if (!videosToProcess.length) return setError("Add at least one English video first.");
    if (busy) return;

    setError(null);
    setNotice(null);
    setPercent(1);
    const controller = new AbortController();
    abortRef.current = controller;
    const signal = controller.signal;

    const langs = targetLanguagesFor(languageChoice);
    const totalVideos = videosToProcess.length;
    const langsPerVideo = langs.length;
    let producedCount = 0;
    let failedCount = 0;
    let firstFailureMessage: string | null = null;
    let firstOutputSelected = Boolean(activeOutputId);

    // Mark targeted videos as queued up front so the user sees the batch plan immediately.
    const targetIds = new Set(videosToProcess.map((v) => v.id));
    setQueue((previous) =>
      previous.map((item) =>
        targetIds.has(item.id)
          ? { ...item, status: "queued", stepLabel: "Waiting in queue", error: null }
          : item,
      ),
    );

    try {
      for (let vIndex = 0; vIndex < totalVideos; vIndex += 1) {
        if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
        // Read latest state for this item in case storedVideoId or duration updated.
        const current = queueRef.current.find((q) => q.id === videosToProcess[vIndex].id) ?? videosToProcess[vIndex];
        const videoPrefix = totalVideos > 1 ? `[Video ${vIndex + 1}/${totalVideos}] ${current.file.name}` : current.file.name;
        const videoBaseSpan = 98 / totalVideos;
        const videoStartPct = 1 + vIndex * videoBaseSpan;

        updateQueueItem(current.id, (prev) => ({
          ...prev,
          status: "working",
          stepLabel: "Preparing English audio…",
          error: null,
        }));

        try {
          // 1) Decode audio & transcribe ONCE per video (shared across Telugu & Hindi!).
          let samples: Float32Array | null = null;
          let videoDuration = current.duration;
          let baseSegments: TranscriptSegment[] = [];
          let sourceMode: SourceMode = "browser";
          const reportAudioFallbackUpload = (ratio: number, detail: string) => {
            setPhase({
              label: `${videoPrefix} · Uploading video for audio extraction`,
              detail,
              target: videoStartPct + videoBaseSpan * (0.05 + ratio * 0.07),
            });
          };

          if (manualOverride !== undefined) {
            if (!videoDuration) {
              samples = await decodeSamplesForItem(current, signal, reportAudioFallbackUpload);
              videoDuration = samples.length / 16000;
              updateQueueItem(current.id, (prev) => ({ ...prev, duration: videoDuration, durationProbed: true }));
            }
            baseSegments = parseManualTranscript(manualOverride, Math.max(1, videoDuration));
            if (!baseSegments.length) throw new Error("Paste at least one English transcript line.");
            sourceMode = "manual";
          } else {
            setPhase({
              label: `${videoPrefix} · Preparing English audio`,
              detail:
                predecodeState?.videoId === current.id && predecodeState.ready
                  ? `Decoded locally in ${(predecodeState.ms / 1000).toFixed(1)}s`
                  : "Decoding directly in your browser · no upload wait",
              target: videoStartPct + videoBaseSpan * 0.05,
            });
            samples = await decodeSamplesForItem(current, signal, reportAudioFallbackUpload);
            const estimated = samples.length / 16000;
            if (!videoDuration && estimated > 0) {
              videoDuration = estimated;
              updateQueueItem(current.id, (prev) => ({ ...prev, duration: estimated, durationProbed: true }));
            }
            if (!videoDuration || videoDuration <= 0) {
              throw new Error("Could not determine video duration. Please use a valid MP4, MOV, or WebM file.");
            }

            updateQueueItem(current.id, (prev) => ({ ...prev, stepLabel: "Transcribing English speech…" }));
            const transcription = await transcribeSamples(samples, videoDuration, signal, (frac, label, detail) => {
              setPhase({
                label: `${videoPrefix} · ${label}`,
                detail,
                target: videoStartPct + videoBaseSpan * (0.05 + frac * 0.23),
              });
            });
            baseSegments = transcription.segments;
            sourceMode = transcription.sourceMode;
            if (!baseSegments.length) {
              throw new Error("No English speech was detected in this video.");
            }
          }

          // Release decoded PCM array as soon as transcription finishes so multi-video queues stay light on RAM.
          samples = null;
          if (predecodedRef.current?.videoId === current.id) {
            predecodedRef.current = null;
          }

          // 2) Upload source video in safe 4 MB chunks ONCE per video (reused by both Telugu & Hindi!).
          updateQueueItem(current.id, (prev) => ({ ...prev, stepLabel: "Uploading video chunks…" }));
          setPhase({
            label: `${videoPrefix} · Uploading video in safe chunks`,
            detail: "4 MB pieces · shared across languages",
            target: videoStartPct + videoBaseSpan * 0.3,
          });
          const storedId = await ensureStoredVideoForItem(current, signal, (ratio, detail) => {
            setPhase({
              label: `${videoPrefix} · Uploading video in safe chunks`,
              detail,
              target: videoStartPct + videoBaseSpan * (0.28 + ratio * 0.08),
            });
          });

          // 3) Generate each requested language sequentially (Telugu, Hindi, or Telugu -> Hindi).
          const langSpan = (videoBaseSpan * 0.64) / langsPerVideo;
          const freshOutputsForRun: DubOutput[] = [];

          for (let lIndex = 0; lIndex < langsPerVideo; lIndex += 1) {
            if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
            const targetLang = langs[lIndex];
            const langTag = langsPerVideo > 1 ? `${languageName(targetLang)} (${lIndex + 1}/${langsPerVideo})` : languageName(targetLang);
            const langStartPct = videoStartPct + videoBaseSpan * 0.36 + lIndex * langSpan;

            updateQueueItem(current.id, (prev) => ({
              ...prev,
              stepLabel: `${langTag} · Translating & dubbing…`,
            }));

            const dubOut = await produceLanguageDubForVideo({
              item: current,
              videoDuration,
              storedId,
              base: baseSegments,
              targetLang,
              sourceMode,
              signal,
              reportLangProgress: (frac, label, detail) => {
                setPhase((previous) => ({
                  label: `${videoPrefix} · ${label}`,
                  detail,
                  target: frac < 0 ? (previous?.target ?? langStartPct) : Math.min(99, langStartPct + frac * langSpan),
                }));
              },
            });

            freshOutputsForRun.push(dubOut);
            producedCount += 1;

            // Attach finished output immediately so the user can watch/download it while remaining items continue!
            updateQueueItem(current.id, (prev) => {
              const otherLangOutputs = prev.outputs.filter((o) => o.language !== targetLang);
              return {
                ...prev,
                outputs: [...otherLangOutputs, dubOut],
                stepLabel:
                  lIndex + 1 < langsPerVideo
                    ? `${languageName(targetLang)} ready · starting ${languageName(langs[lIndex + 1])}…`
                    : `Ready · ${langsPerVideo > 1 ? "Telugu & Hindi" : languageName(targetLang)}`,
              };
            });

            if (!firstOutputSelected) {
              firstOutputSelected = true;
              setActiveOutputId(dubOut.id);
            }
            void loadProjects();
          }

          const warningMsg = freshOutputsForRun.find((o) => o.warning)?.warning ?? null;
          updateQueueItem(current.id, (prev) => ({
            ...prev,
            status: "done",
            completedSignature: runSignature,
            stepLabel:
              langsPerVideo > 1
                ? "Ready · Telugu & Hindi MP4s"
                : `Ready · ${languageName(langs[0])} MP4`,
            error: warningMsg,
          }));
        } catch (videoErr) {
          if (videoErr instanceof DOMException && videoErr.name === "AbortError") {
            throw videoErr;
          }
          failedCount += 1;
          const message = videoErr instanceof Error ? videoErr.message : "Could not dub this video.";
          if (!firstFailureMessage) firstFailureMessage = message;
          updateQueueItem(current.id, (prev) => ({
            ...prev,
            status: "error",
            stepLabel: "Failed",
            error: message,
          }));
        }
      }

      if (producedCount > 0) {
        setPercent(100);
        setPhase(null);
        const summary =
          failedCount > 0
            ? `Finished ${producedCount} dubbed MP4${producedCount === 1 ? "" : "s"} (${failedCount} video failed — see queue to retry).`
            : `Ready — ${producedCount} dubbed MP4${producedCount === 1 ? "" : "s"} (${languageSelectionLabel(languageChoice)} · ${selectedVoice.name}).`;
        setNotice(summary);
        window.setTimeout(() => setPercent(0), 700);
        document.getElementById("download")?.scrollIntoView({ behavior: "smooth", block: "start" });
      } else if (firstFailureMessage) {
        setError(firstFailureMessage);
      }
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") {
        setNotice("Cancelled.");
      } else {
        setError(caught instanceof Error ? caught.message : "Batch conversion stopped unexpectedly.");
      }
    } finally {
      abortRef.current = null;
      cancelRef.current = null;
      setPhase(null);
      setPercent(0);
    }
  }

  function handleGeneratePrimary() {
    if (!queue.length) return setError("Add at least one English video first.");
    const targets = pendingForCurrentSignature.length > 0 ? pendingForCurrentSignature : queue;
    void runQueue(targets);
  }

  function handleGenerateAll() {
    if (!queue.length) return;
    void runQueue(queue);
  }

  function handleRetryOne(videoId: string) {
    const item = queue.find((q) => q.id === videoId);
    if (item) void runQueue([item]);
  }

  function handleGenerateFromManual() {
    const target = selectedSource ?? queue[0];
    if (!target) return setError("Add a video first.");
    if (!manualText.trim()) return setError("Paste at least one English transcript line.");
    void runQueue([target], manualText);
  }

  async function downloadAllOutputs() {
    if (!allOutputs.length || downloadingAll) return;
    setDownloadingAll(true);
    try {
      for (let i = 0; i < allOutputs.length; i += 1) {
        const out = allOutputs[i];
        const link = document.createElement("a");
        link.href = out.downloadUrl;
        link.download = out.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        if (i + 1 < allOutputs.length) {
          await new Promise((resolve) => setTimeout(resolve, 550));
        }
      }
      setNotice(`Started downloading ${allOutputs.length} MP4 files.`);
    } finally {
      setDownloadingAll(false);
    }
  }

  async function saveVoiceKey() {
    setSavingKey(true);
    setKeyMessage(null);
    try {
      const response = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerChoice, key: providerKey }),
      });
      const data = (await response.json()) as { error?: string; providers?: ProviderInfo[]; realVoiceActive?: boolean };
      if (!response.ok) throw new Error(data.error || "Could not save the key.");
      if (data.providers) {
        setCapabilities((previous) =>
          previous ? { ...previous, providers: data.providers!, realVoiceActive: Boolean(data.realVoiceActive) } : previous,
        );
      }
      setProviderKey("");
      setKeyMessage(data.realVoiceActive ? "Real neural voice is now active." : "Key saved.");
      setNotice(data.realVoiceActive ? "Real neural voice is active. Generate again to hear it." : "Key saved.");
    } catch (caught) {
      setKeyMessage(caught instanceof Error ? caught.message : "Could not save the key.");
    } finally {
      setSavingKey(false);
    }
  }

  async function previewVoice(sampleLang: LanguageCode) {
    setPreviewingLang(sampleLang);
    setPreviewNote(null);
    try {
      const response = await fetch("/api/settings/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: sampleLang, voice: voiceId }),
      });
      const data = (await response.json()) as { error?: string; real?: boolean; provider?: string; audio?: string };
      if (!response.ok || !data.audio) throw new Error(data.error || "Could not play a sample right now.");
      previewAudioRef.current?.pause();
      const audio = new Audio(URL.createObjectURL(base64ToAudioBlob(data.audio)));
      previewAudioRef.current = audio;
      await audio.play();
      setPreviewNote(`Playing ${selectedVoice.name} · ${languageName(sampleLang)}`);
    } catch (caught) {
      setPreviewNote(caught instanceof Error ? caught.message : "Could not play a sample right now.");
    } finally {
      setPreviewingLang(null);
    }
  }

  async function testVoiceKey() {
    setSavingKey(true);
    setKeyMessage(null);
    const sampleLang: LanguageCode = languageChoice === "hi" ? "hi" : "te";
    try {
      const response = await fetch("/api/settings/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: sampleLang, voice: voiceId }),
      });
      const data = (await response.json()) as { error?: string; real?: boolean; provider?: string; audio?: string };
      if (!response.ok || !data.audio) throw new Error(data.error || "No voice provider is configured.");
      const url = URL.createObjectURL(base64ToAudioBlob(data.audio));
      const audio = new Audio(url);
      await audio.play().catch(() => undefined);
      setKeyMessage(data.real ? `✓ Real voice confirmed (${data.provider}). Generate to use it.` : "This sample came from the fallback voice.");
    } catch (caught) {
      setKeyMessage(caught instanceof Error ? caught.message : "Could not test the voice.");
    } finally {
      setSavingKey(false);
    }
  }

  async function clearHistory() {
    try {
      const response = await fetch("/api/projects", { method: "DELETE" });
      if (!response.ok) throw new Error("Could not clear sessions");
      setProjects([]);
      setNotice("Session history cleared.");
    } catch {
      setError("Could not clear session history.");
    }
  }

  const stepNames = ["Upload queue", "Language & voice", "Generate", "Download"];
  const outputReady = allOutputs.length > 0;
  const activeStep = outputReady && !busy ? 3 : busy ? 2 : queue.length > 0 ? 1 : 0;

  const primaryTargetsCount = pendingForCurrentSignature.length > 0 ? pendingForCurrentSignature.length : queue.length;
  const plannedMp4Count = primaryTargetsCount * targetLanguages.length;

  const primaryButtonText = (() => {
    if (busy) return "Converting queue…";
    if (!queue.length) return "⚡ Generate dubbed video";
    const partialNew = pendingForCurrentSignature.length > 0 && pendingForCurrentSignature.length < queue.length;
    if (partialNew) {
      return `⚡ Convert ${pendingForCurrentSignature.length} remaining video${pendingForCurrentSignature.length === 1 ? "" : "s"} (${plannedMp4Count} MP4${plannedMp4Count === 1 ? "" : "s"})`;
    }
    if (queue.length === 1 && languageChoice === "both") {
      return "⚡ Generate in Telugu & Hindi (2 MP4s)";
    }
    if (queue.length === 1) {
      return `⚡ Generate ${languageName(languageChoice as LanguageCode)} video`;
    }
    if (languageChoice === "both") {
      return `⚡ Convert ${queue.length} videos · Both languages (${plannedMp4Count} MP4s)`;
    }
    return `⚡ Convert ${queue.length} videos one by one`;
  })();

  return (
    <main className="min-h-screen">
      <div className="mx-auto max-w-[1280px] px-4 pb-20 sm:px-6 lg:px-10">
        <header className="flex items-center justify-between gap-4 py-7">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br from-lime-300 via-teal-300 to-indigo-300 text-slate-950 shadow-lg shadow-teal-400/10">
              <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M3 12h2m3-5v10m4-14v18m4-13v8m4-5v2" />
              </svg>
            </div>
            <div>
              <div className="text-lg font-bold tracking-[-0.03em] text-white">DubSync<span className="text-lime-300">.</span></div>
              <div className="text-[10px] font-semibold uppercase tracking-[0.18em] text-slate-500">Batch &amp; dual-language dubbing</div>
            </div>
          </div>
          <div className="hidden items-center gap-2 sm:flex">
            <span className="rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300">
              {capabilities?.openai ? "✦ Cloud AI active" : "✦ Real neural voices · no key needed"}
            </span>
            <span className="rounded-full border border-lime-200/20 bg-lime-200/10 px-3 py-1.5 text-xs text-lime-200">తెలుగు · हिन्दी · Both</span>
          </div>
        </header>

        <section className="relative overflow-hidden rounded-[2rem] border border-white/10 bg-slate-950/35 px-6 py-10 sm:px-10 sm:py-12">
          <div className="pointer-events-none absolute -right-16 -top-28 h-72 w-72 rounded-full bg-teal-400/15 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-32 left-1/3 h-72 w-72 rounded-full bg-indigo-500/15 blur-3xl" />
          <div className="relative grid items-center gap-8 lg:grid-cols-[1.35fr_0.65fr]">
            <div>
              <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300">
                <span className="h-2 w-2 rounded-full bg-lime-300 pulse-dot" />
                Queue multiple videos → Telugu, Hindi, or Both → convert one by one
              </div>
              <h1 className="max-w-4xl text-4xl font-bold leading-[1.05] tracking-[-0.05em] text-white sm:text-6xl">
                Batch dubbing. Real voices. <span className="text-gradient">Perfectly synced.</span>
              </h1>
              <p className="mt-5 max-w-2xl text-base leading-relaxed text-slate-300 sm:text-lg">
                Drop one or many English videos, choose Telugu, Hindi, or <strong>both languages at once</strong>, and press Generate. Each video converts one by one with natural neural pacing locked to the exact video duration.
              </p>
              <div className="mt-7 flex flex-wrap gap-2 text-xs text-slate-300">
                {[
                  "Multi-video sequential queue",
                  "Generate in Telugu, Hindi, or Both",
                  "Real male & female neural voices",
                  "Exact video-length sync",
                ].map((item) => (
                  <span key={item} className="rounded-full border border-white/10 bg-slate-900/60 px-3 py-2">✓ {item}</span>
                ))}
              </div>
            </div>
            <div className="glass rounded-3xl p-5">
              <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-slate-500">Current batch plan</div>
              <div className="mt-5 space-y-3">
                {[
                  {
                    icon: "🎬",
                    label: "Videos queued",
                    value: queue.length
                      ? `${queue.length} video${queue.length === 1 ? "" : "s"}${totalDuration > 0 ? ` · ${formatClock(totalDuration)}` : ""}`
                      : "Waiting for upload",
                  },
                  { icon: "🌐", label: "Target language", value: languageSelectionLabel(languageChoice) },
                  { icon: selectedVoice.icon, label: "Voice", value: selectedVoice.name },
                  {
                    icon: "📦",
                    label: "Planned output",
                    value: queue.length
                      ? `${queue.length * targetLanguages.length} MP4 file${queue.length * targetLanguages.length === 1 ? "" : "s"}`
                      : "Exact video-length MP4s",
                  },
                ].map((item, index) => (
                  <div key={item.label} className="flex items-center gap-3">
                    <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-base">{item.icon}</div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-slate-100">{item.label}</div>
                      <div className="truncate text-xs text-slate-500">{item.value}</div>
                    </div>
                    <span className="text-xs font-semibold text-lime-300">0{index + 1}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        <div className="mt-6 grid gap-3 rounded-2xl border border-white/10 bg-slate-950/35 p-3 sm:grid-cols-4">
          {stepNames.map((name, index) => {
            const done = index < activeStep || (index === 3 && outputReady && !busy);
            const active = index === activeStep;
            return (
              <div key={name} className={`flex items-center gap-2 rounded-xl px-3 py-2.5 ${active ? "bg-white/8" : ""}`}>
                <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${done ? "bg-lime-300 text-slate-950" : active ? "border border-lime-300/50 text-lime-200" : "border border-white/10 text-slate-500"}`}>
                  {done ? "✓" : index + 1}
                </span>
                <span className={`truncate text-xs font-semibold ${done || active ? "text-slate-100" : "text-slate-500"}`}>{name}</span>
              </div>
            );
          })}
        </div>

        {(busy || error || notice) && (
          <div className="mt-5 space-y-3">
            {busy && phase && (
              <div className="glass rounded-2xl px-4 py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                      <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-teal-300" />
                      <span className="truncate">{phase.label}</span>
                    </div>
                    <div className="mt-1 truncate text-xs text-slate-400">{phase.detail}</div>
                  </div>
                  <div className="flex items-center gap-4">
                    <div className="text-right">
                      <div className="text-2xl font-bold text-teal-200 tnum">{Math.round(percent)}%</div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-500 tnum">{elapsed.toFixed(1)}s elapsed</div>
                    </div>
                    <button type="button" onClick={cancelWork} className="btn-ghost rounded-lg px-3 py-2 text-xs font-semibold">Stop</button>
                  </div>
                </div>
                <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-800">
                  <div className="h-full rounded-full bg-gradient-to-r from-lime-300 via-teal-300 to-indigo-300 transition-[width] duration-200 ease-out" style={{ width: `${Math.max(2, percent)}%` }} />
                </div>
              </div>
            )}
            {error && (
              <div className="flex items-start gap-3 rounded-2xl border border-rose-400/25 bg-rose-500/10 px-4 py-3 text-sm text-rose-100">
                <span className="text-lg leading-none">!</span>
                <span className="flex-1 leading-relaxed">{error}</span>
                <button type="button" onClick={() => setError(null)} className="text-rose-200/70 hover:text-white">✕</button>
              </div>
            )}
            {notice && !error && (
              <div className="flex items-start gap-3 rounded-2xl border border-lime-300/20 bg-lime-300/8 px-4 py-3 text-sm text-lime-100">
                <span className="text-base leading-none">✓</span>
                <span className="flex-1 leading-relaxed">{notice}</span>
                <button type="button" onClick={() => setNotice(null)} className="text-lime-100/60 hover:text-white">✕</button>
              </div>
            )}
          </div>
        )}

        <div className="mt-7 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="space-y-6">
            <section id="upload" className="glass scroll-mt-6 rounded-3xl p-5 sm:p-7">
              <SectionHeading
                number="01"
                title="Upload English video(s)"
                detail="Select or drop one video or a whole batch. Multiple videos are queued and converted strictly one by one, replacing the original English voice track."
                right={
                  <span className="rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-400">
                    {queue.length ? `${queue.length} in queue` : "Multi-upload · MP4 · MOV · WebM · MKV"}
                  </span>
                }
              />
              <div
                onDragOver={(event) => { event.preventDefault(); setDragActive(true); }}
                onDragLeave={() => setDragActive(false)}
                onDrop={handleDrop}
                className={`dropzone rounded-2xl p-6 text-center ${dragActive ? "drag-active" : ""}`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="video/*,.mp4,.mov,.webm,.mkv,.avi,.m4v"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-lime-200/20 bg-lime-200/10 text-2xl text-lime-200">↥</div>
                <div className="mt-4 text-base font-semibold text-white">
                  {queue.length ? "Drop more videos here to add to your queue" : "Drop one or multiple English videos here"}
                </div>
                <div className="mt-1 text-sm text-slate-400">Clear English narration works best · up to 250 MB per video.</div>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                  <button type="button" onClick={() => fileInputRef.current?.click()} disabled={busy} className="btn-ghost rounded-xl px-5 py-2.5 text-sm font-semibold">
                    {queue.length ? "+ Add more videos" : "Browse video files"}
                  </button>
                  {queue.length > 1 && (
                    <button type="button" onClick={clearQueue} disabled={busy} className="rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 text-xs font-semibold text-slate-400 transition hover:border-rose-300/35 hover:text-rose-200 disabled:opacity-40">
                      Clear all ({queue.length})
                    </button>
                  )}
                </div>
              </div>

              {queue.length > 0 && (
                <div className="mt-5 space-y-4">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">
                      <span>Conversion queue ({queue.length} {queue.length === 1 ? "video" : "videos"} · converts top to bottom)</span>
                      {predecodeState?.videoId === queue[0]?.id && predecodeState.ready && (
                        <span className="normal-case tracking-normal text-lime-200">
                          ✓ First video audio pre-decoded ({(predecodeState.ms / 1000).toFixed(1)}s)
                        </span>
                      )}
                    </div>
                    <div className="clip-scroll max-h-80 space-y-2 overflow-y-auto pr-1">
                      {queue.map((item, index) => {
                        const isSelected = selectedSource?.id === item.id;
                        const statusStyles =
                          item.status === "working"
                            ? "border-teal-300/45 bg-teal-300/12 text-teal-100"
                            : item.status === "done"
                              ? "border-lime-300/40 bg-lime-300/12 text-lime-200"
                              : item.status === "error"
                                ? "border-rose-400/40 bg-rose-500/12 text-rose-200"
                                : "border-white/10 bg-white/5 text-slate-300";

                        return (
                          <div
                            key={item.id}
                            onClick={() => setSelectedSourceId(item.id)}
                            className={`cursor-pointer rounded-2xl border p-3 transition ${
                              isSelected ? "border-lime-300/45 bg-slate-900/75" : "border-white/10 bg-slate-950/40 hover:border-white/25"
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-xs font-bold text-slate-300 tnum">
                                  {String(index + 1).padStart(2, "0")}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-sm font-semibold text-white">{item.file.name}</div>
                                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400 tnum">
                                    <span>{formatBytes(item.file.size)}</span>
                                    <span>·</span>
                                    <span>{item.duration > 0 ? formatClock(item.duration) : item.durationProbed ? "Auto-detect on run" : "Reading length…"}</span>
                                    <span>·</span>
                                    <span className="truncate text-slate-300">{item.stepLabel}</span>
                                  </div>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
                                {item.outputs.map((out) => (
                                  <a
                                    key={out.id}
                                    href={out.downloadUrl}
                                    download={out.name}
                                    className="rounded-lg border border-lime-300/35 bg-lime-300/12 px-2.5 py-1 text-[11px] font-bold text-lime-200 transition hover:bg-lime-300/20"
                                    title={`Download ${out.name}`}
                                  >
                                    ⬇ {out.language.toUpperCase()}
                                  </a>
                                ))}

                                <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${statusStyles}`}>
                                  {item.status === "working" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-teal-300" />}
                                  {item.status === "working"
                                    ? "Converting"
                                    : item.status === "done"
                                      ? "✓ Done"
                                      : item.status === "error"
                                        ? "! Error"
                                        : "Queued"}
                                </span>

                                {item.status === "error" && !busy && (
                                  <button
                                    type="button"
                                    onClick={() => handleRetryOne(item.id)}
                                    className="btn-ghost rounded-lg px-2.5 py-1 text-xs font-semibold text-amber-200"
                                  >
                                    ↻ Retry
                                  </button>
                                )}

                                {queue.length > 1 && !busy && (
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => moveVideo(item.id, -1)}
                                      disabled={index === 0}
                                      title="Move earlier in queue"
                                      className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-xs text-slate-300 hover:border-white/25 disabled:opacity-30"
                                    >
                                      ↑
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => moveVideo(item.id, 1)}
                                      disabled={index === queue.length - 1}
                                      title="Move later in queue"
                                      className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-xs text-slate-300 hover:border-white/25 disabled:opacity-30"
                                    >
                                      ↓
                                    </button>
                                  </div>
                                )}

                                {!busy && (
                                  <button
                                    type="button"
                                    onClick={() => removeVideo(item.id)}
                                    title="Remove video from queue"
                                    className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-xs text-slate-400 transition hover:border-rose-400/40 hover:text-rose-200"
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>
                            {item.error && (
                              <div className="mt-2 rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                                {item.error}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {selectedSource && (
                    <div className="grid gap-4 rounded-2xl border border-white/10 bg-slate-950/30 p-4 sm:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
                      <div className="overflow-hidden rounded-xl border border-white/10 bg-black/60">
                        <video key={selectedSource.previewUrl} src={selectedSource.previewUrl} controls playsInline preload="metadata" className="aspect-video w-full bg-black" />
                      </div>
                      <div className="space-y-2.5">
                        <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                          Selected source preview
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <Stat label="File" value={selectedSource.file.name} />
                          <Stat label="Size" value={formatBytes(selectedSource.file.size)} />
                          <Stat label="Length" value={selectedSource.duration > 0 ? formatClock(selectedSource.duration) : "Auto"} accent="text-teal-200" />
                          <Stat label="Original voice" value="Will be removed" accent="text-rose-200" />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section id="selection" className="glass scroll-mt-6 rounded-3xl p-5 sm:p-7">
              <SectionHeading
                number="02"
                title="Choose language and voice"
                detail="Pick Telugu, Hindi, or Both Languages at once — and choose the voice profile applied across your video queue."
              />
              <div className="mb-6">
                <div className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">Translate to</div>
                <div className="grid gap-3 sm:grid-cols-3">
                  {LANGUAGES.map((item) => (
                    <button
                      key={item.code}
                      type="button"
                      disabled={busy}
                      onClick={() => setLanguageChoice(item.code)}
                      className={`rounded-2xl border p-4 text-left transition ${
                        languageChoice === item.code
                          ? "border-lime-300/55 bg-lime-300/10 shadow-lg shadow-lime-300/5"
                          : "border-white/10 bg-slate-950/35 hover:border-white/25"
                      } disabled:opacity-50`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-2xl font-semibold text-white">{item.native}</span>
                        <span className={`rounded-md px-2 py-1 text-[10px] font-bold ${languageChoice === item.code ? "bg-lime-300 text-slate-950" : "bg-white/8 text-slate-400"}`}>
                          {item.short}
                        </span>
                      </div>
                      <div className="mt-1.5 text-sm font-medium text-slate-200">{item.name} only</div>
                      <div className="mt-0.5 text-xs text-slate-400">1 dubbed MP4 per video</div>
                    </button>
                  ))}

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setLanguageChoice("both")}
                    className={`rounded-2xl border p-4 text-left transition ${
                      languageChoice === "both"
                        ? "border-teal-300/65 bg-gradient-to-br from-lime-300/14 via-teal-300/12 to-indigo-400/10 shadow-lg shadow-teal-300/10"
                        : "border-white/10 bg-slate-950/35 hover:border-white/25"
                    } disabled:opacity-50`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xl font-semibold text-white">తెలుగు + हिन्दी</span>
                      <span className={`shrink-0 rounded-md px-2 py-1 text-[10px] font-bold ${languageChoice === "both" ? "bg-gradient-to-r from-lime-300 to-teal-300 text-slate-950" : "bg-white/8 text-slate-400"}`}>
                        BOTH
                      </span>
                    </div>
                    <div className="mt-1.5 text-sm font-medium text-slate-100">Both Languages</div>
                    <div className="mt-0.5 text-xs text-slate-400">Generates Telugu &amp; Hindi MP4s</div>
                  </button>
                </div>
              </div>

              <div>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">Voice</div>
                  <div className="flex flex-wrap items-center gap-2">
                    {previewNote && <span className="text-xs text-slate-400">{previewNote}</span>}
                    {languageChoice === "both" ? (
                      <>
                        <button
                          type="button"
                          onClick={() => previewVoice("te")}
                          disabled={previewingLang !== null}
                          className="btn-ghost rounded-xl px-3.5 py-1.5 text-xs font-semibold"
                        >
                          {previewingLang === "te" ? "Loading…" : `▶ Preview Telugu`}
                        </button>
                        <button
                          type="button"
                          onClick={() => previewVoice("hi")}
                          disabled={previewingLang !== null}
                          className="btn-ghost rounded-xl px-3.5 py-1.5 text-xs font-semibold"
                        >
                          {previewingLang === "hi" ? "Loading…" : `▶ Preview Hindi`}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => previewVoice(languageChoice)}
                        disabled={previewingLang !== null}
                        className="btn-ghost rounded-xl px-4 py-2 text-xs font-semibold"
                      >
                        {previewingLang !== null ? "Loading sample…" : `▶ Preview ${selectedVoice.name}`}
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {VOICE_PROFILES.map((voice) => (
                    <button
                      key={voice.id}
                      type="button"
                      disabled={busy}
                      onClick={() => setVoiceId(voice.id)}
                      className={`rounded-2xl border p-3 text-left transition ${
                        voiceId === voice.id ? "border-teal-300/55 bg-teal-300/10" : "border-white/10 bg-slate-950/35 hover:border-white/25"
                      } disabled:opacity-50`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-xl">{voice.icon}</span>
                        <span className="text-sm font-semibold text-white">{voice.name}</span>
                        {voiceId === voice.id && <span className="ml-auto text-xs font-bold text-teal-200">✓</span>}
                      </div>
                      <div className="mt-1.5 text-xs leading-relaxed text-slate-400">{voice.description}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div className={`mt-6 rounded-2xl border p-4 ${capabilities?.realVoiceActive ? "border-lime-300/30 bg-lime-300/8" : "border-amber-300/25 bg-amber-300/8"}`}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-white">
                    <span>{capabilities?.realVoiceActive ? "✓" : "⚠"}</span>
                    Voice engine: {capabilities?.activeVoiceProvider ?? "checking…"}
                  </div>
                  <button type="button" onClick={() => setVoiceSetupOpen((open) => !open)} className="btn-ghost rounded-xl px-4 py-2 text-xs font-semibold">
                    {voiceSetupOpen ? "Hide setup" : capabilities?.realVoiceActive ? "Use my own key (optional)" : "Add my own voice key"}
                  </button>
                </div>
                {!capabilities?.realVoiceActive && (
                  <p className="mt-2 text-xs leading-relaxed text-amber-100/80">
                    The built-in neural voice service is unreachable right now, so only the basic fallback voice is available. Try again in a moment, or add your own Google Cloud, ElevenLabs, or OpenAI key. Keys are stored server-side and never sent to the browser.
                  </p>
                )}
                {voiceSetupOpen && (
                  <div className="mt-4 space-y-3 rounded-xl border border-white/10 bg-slate-950/40 p-3">
                    <div className="grid gap-2 sm:grid-cols-3">
                      {(["google", "elevenlabs", "openai"] as const).map((id) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setProviderChoice(id)}
                          className={`rounded-xl border px-3 py-2 text-left text-xs font-semibold transition ${
                            providerChoice === id ? "border-teal-300/60 bg-teal-300/10 text-white" : "border-white/10 bg-white/5 text-slate-300"
                          }`}
                        >
                          {id === "google" ? "Google Cloud" : id === "elevenlabs" ? "ElevenLabs" : "OpenAI"}
                          <span className="mt-0.5 block text-[10px] font-normal text-slate-500">
                            {capabilities?.providers.find((p) => p.id === id)?.available ? "key saved" : "not configured"}
                          </span>
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        type="password"
                        value={providerKey}
                        onChange={(event) => setProviderKey(event.target.value)}
                        placeholder={
                          providerChoice === "google"
                            ? "Google Cloud TTS API key"
                            : providerChoice === "elevenlabs"
                              ? "ElevenLabs API key (xi-api-key)"
                              : "OpenAI API key (sk-…)"
                        }
                        className="field min-w-0 flex-1 px-3 py-2 text-sm"
                      />
                      <button type="button" onClick={saveVoiceKey} disabled={savingKey || providerKey.trim().length < 12} className="btn-gradient rounded-xl px-4 py-2 text-sm font-bold">
                        {savingKey ? "Saving…" : "Save key"}
                      </button>
                      <button type="button" onClick={testVoiceKey} disabled={savingKey} className="btn-ghost rounded-xl px-4 py-2 text-sm font-semibold">
                        ▶ Hear a sample
                      </button>
                    </div>
                    <p className="text-[11px] leading-relaxed text-slate-500">
                      Google Cloud gives native Telugu (te-IN) and Hindi (hi-IN) neural voices with male/female options. Leave empty and save to remove a key.
                    </p>
                    {keyMessage && <p className="text-xs font-semibold text-lime-200">{keyMessage}</p>}
                  </div>
                )}
              </div>
            </section>

            <section id="generate" className="glass scroll-mt-6 rounded-3xl p-5 sm:p-7">
              <SectionHeading
                number="03"
                title={queue.length > 1 ? "Convert your video queue one by one" : "Generate your dubbed video"}
                detail={
                  languageChoice === "both"
                    ? "Each video is transcribed and uploaded only once, then rendered in Telugu followed by Hindi with natural voice pacing."
                    : "Each queued video is transcribed, translated, spoken in your chosen voice, and rendered one by one."
                }
                right={
                  queue.length > 0 ? (
                    <span className="rounded-full border border-teal-300/25 bg-teal-300/10 px-3 py-1.5 text-xs font-semibold text-teal-200">
                      {queue.length * targetLanguages.length} MP4{queue.length * targetLanguages.length === 1 ? "" : "s"} total
                    </span>
                  ) : null
                }
              />
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" onClick={handleGeneratePrimary} disabled={!queue.length || busy} className="btn-gradient rounded-xl px-7 py-4 text-sm font-bold">
                  {primaryButtonText}
                </button>
                {pendingForCurrentSignature.length > 0 && pendingForCurrentSignature.length < queue.length && !busy && (
                  <button type="button" onClick={handleGenerateAll} className="btn-ghost rounded-xl px-4 py-4 text-xs font-semibold">
                    ↻ Re-run all ({queue.length})
                  </button>
                )}
                <div className="text-xs leading-relaxed text-slate-400">
                  {languageSelectionLabel(languageChoice)} · {selectedVoice.name}<br />
                  {queue.length
                    ? `${queue.length} video${queue.length === 1 ? "" : "s"} queued · converts sequentially`
                    : "Add one or more videos above to begin"}
                </div>
              </div>

              <details className="mt-5 rounded-2xl border border-white/10 bg-slate-950/35 p-4">
                <summary className="cursor-pointer text-sm font-semibold text-slate-300">
                  Speech not detected? Paste English script for {selectedSource ? `"${selectedSource.file.name}"` : "selected video"}
                </summary>
                <p className="mt-2 text-xs text-slate-500">
                  One line per phrase. Optional timing: <span className="font-mono text-teal-200">0:04-0:09 Your sentence</span>. Generates in {languageSelectionLabel(languageChoice)}.
                </p>
                <textarea
                  value={manualText}
                  onChange={(event) => setManualText(event.target.value)}
                  rows={5}
                  className="field mt-3 resize-y p-3 font-mono text-sm leading-6"
                  placeholder="0:00-0:04 Welcome to our story."
                />
                <button type="button" onClick={handleGenerateFromManual} disabled={!queue.length || busy} className="btn-ghost mt-3 rounded-xl px-4 py-2 text-sm font-semibold">
                  Generate from pasted script ({languageSelectionLabel(languageChoice)})
                </button>
              </details>
            </section>

            {outputReady && (
              <section id="download" className="glass scroll-mt-6 rounded-3xl p-5 sm:p-7">
                <SectionHeading
                  number="04"
                  title={allOutputs.length > 1 ? `Your dubbed videos (${allOutputs.length} ready)` : "Your dubbed video is ready"}
                  detail="Original English audio has been removed and each new voice track matches its video's exact length. Preview any output below or download MP4s directly."
                  right={
                    allOutputs.length > 1 ? (
                      <button
                        type="button"
                        onClick={downloadAllOutputs}
                        disabled={downloadingAll}
                        className="btn-gradient rounded-xl px-4 py-2.5 text-xs font-bold"
                      >
                        {downloadingAll ? "Starting downloads…" : `⬇ Download all (${allOutputs.length} MP4s)`}
                      </button>
                    ) : null
                  }
                />

                {activeOutput && (
                  <div className="overflow-hidden rounded-2xl border border-lime-300/20 bg-black">
                    <video key={activeOutput.playUrl} src={activeOutput.playUrl} controls playsInline preload="metadata" className="aspect-video w-full bg-black" />
                    <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-950/80 px-4 py-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`rounded-md px-2 py-0.5 text-[10px] font-bold ${activeOutput.language === "te" ? "bg-lime-300 text-slate-950" : "bg-teal-300 text-slate-950"}`}>
                            {activeOutput.language === "te" ? "తెలుగు · TELUGU" : "हिन्दी · HINDI"}
                          </span>
                          <span className="truncate text-sm font-semibold text-slate-100">{activeOutput.name}</span>
                        </div>
                        <div className="mt-1 text-xs text-slate-400 tnum">
                          Source: {activeOutput.sourceFileName} · {formatClock(activeOutput.duration)} · {activeOutput.lines} lines · {activeOutput.voice} · {formatBytes(activeOutput.size)}
                          {activeOutput.converted ? " · converted to H.264" : ""}
                        </div>
                      </div>
                      <a href={activeOutput.downloadUrl} download={activeOutput.name} className="btn-gradient rounded-xl px-5 py-2.5 text-sm font-bold">
                        ⬇ Download MP4 · {formatBytes(activeOutput.size)}
                      </a>
                    </div>
                  </div>
                )}

                {allOutputs.length > 1 && (
                  <div className="mt-4 grid gap-3 sm:grid-cols-2">
                    {allOutputs.map((out) => {
                      const isPlaying = activeOutput?.id === out.id;
                      return (
                        <div
                          key={out.id}
                          className={`rounded-2xl border p-4 transition ${
                            isPlaying ? "border-lime-300/45 bg-lime-300/8" : "border-white/10 bg-slate-950/40"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <span
                                className={`inline-block rounded-md px-2 py-0.5 text-[10px] font-bold ${
                                  out.language === "te" ? "bg-lime-300/20 text-lime-200" : "bg-teal-300/20 text-teal-200"
                                }`}
                              >
                                {out.language === "te" ? "తెలుగు · Telugu" : "हिन्दी · Hindi"}
                              </span>
                              <div className="mt-1.5 truncate text-sm font-semibold text-white" title={out.name}>
                                {out.name}
                              </div>
                              <div className="mt-0.5 truncate text-xs text-slate-400" title={out.sourceFileName}>
                                From {out.sourceFileName}
                              </div>
                            </div>
                            <span className="shrink-0 text-xs font-semibold text-slate-400 tnum">{formatClock(out.duration)}</span>
                          </div>

                          <div className="mt-2 text-[11px] text-slate-500 tnum">
                            {out.lines} lines · {out.voice} · {formatBytes(out.size)}
                          </div>

                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setActiveOutputId(out.id)}
                              className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                                isPlaying ? "bg-white/15 text-white" : "btn-ghost"
                              }`}
                            >
                              {isPlaying ? "▶ Playing above" : "▶ Preview"}
                            </button>
                            <a href={out.downloadUrl} download={out.name} className="btn-gradient rounded-xl px-3.5 py-2 text-xs font-bold">
                              ⬇ Download MP4
                            </a>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {activeOutput && activeOutput.completedLines.length > 0 && (
                  <details className="mt-4 rounded-2xl border border-white/10 bg-slate-950/35 p-4">
                    <summary className="cursor-pointer text-sm font-semibold text-slate-300">
                      View detected script and {languageName(activeOutput.language)} translation ({activeOutput.completedLines.length} lines)
                    </summary>
                    <div className="clip-scroll mt-3 max-h-80 space-y-2 overflow-y-auto pr-1">
                      {activeOutput.completedLines.map((line, index) => (
                        <div key={index} className="rounded-xl border border-white/8 bg-black/20 p-3">
                          <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500 tnum">
                            {formatClock(line.start)} → {formatClock(line.end)} · {line.fit.toFixed(2)}× fit
                          </div>
                          <div className="text-sm text-slate-300">{line.english}</div>
                          <div className="mt-1 text-sm text-teal-100">{line.translated}</div>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </section>
            )}
          </div>

          <aside className="space-y-5 lg:sticky lg:top-6">
            <div className="glass rounded-3xl p-5">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-white">Batch summary</h3>
                <span className="rounded-full border border-teal-300/20 bg-teal-300/8 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-teal-200">Live</span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-2">
                <Stat label="Videos queued" value={queue.length ? String(queue.length) : "—"} accent="text-teal-200" />
                <Stat label="Languages" value={languageChoice === "both" ? "TE + HI" : languageChoice.toUpperCase()} accent="text-lime-200" />
                <Stat label="Voice" value={selectedVoice.name} />
                <Stat label="MP4s ready" value={allOutputs.length ? `${allOutputs.length} / ${queue.length * targetLanguages.length}` : "—"} />
              </div>
              <div className="mt-4 space-y-2 border-t border-white/8 pt-4 text-xs">
                <div className="flex justify-between gap-3"><span className="text-slate-500">Original audio</span><span className="font-semibold text-rose-200">Removed</span></div>
                <div className="flex justify-between gap-3"><span className="text-slate-500">Queue order</span><span className="font-semibold text-slate-200">One by one</span></div>
                <div className="flex justify-between gap-3"><span className="text-slate-500">Dual-language</span><span className="font-semibold text-slate-200">{languageChoice === "both" ? "1 transcription shared" : "Single language"}</span></div>
                <div className="flex justify-between gap-3"><span className="text-slate-500">Status</span><span className={`font-semibold ${outputReady && !busy ? "text-lime-200" : "text-slate-300"}`}>{busy ? "Converting…" : outputReady ? "Ready" : "Waiting"}</span></div>
              </div>
            </div>

            <div className="glass rounded-3xl p-5">
              <h3 className="text-sm font-bold text-white">Smart batch &amp; sync</h3>
              <div className="mt-4 rounded-xl border border-white/8 bg-slate-950/35 p-3 text-xs leading-relaxed text-slate-400">
                When converting multiple videos or generating in <span className="font-semibold text-lime-200">Both Languages</span>, each video is decoded, transcribed, and uploaded only once. Every output MP4 is locked to its source video&apos;s exact length with natural neural voice pacing.
              </div>
              <div className="mt-3 flex items-center gap-2 text-xs text-lime-200"><span className="h-2 w-2 rounded-full bg-lime-300" /> Each finished video unlocks immediately while the queue continues</div>
            </div>

            <div className="glass rounded-3xl p-5">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-white">Recent renders</h3>
                {projects.length > 0 && <button type="button" onClick={clearHistory} className="text-xs text-slate-500 transition hover:text-rose-300">Clear</button>}
              </div>
              <div className="clip-scroll mt-3 max-h-64 space-y-2 overflow-y-auto pr-1">
                {projects.length === 0 && <div className="rounded-xl border border-white/8 bg-slate-950/35 p-4 text-center text-xs text-slate-500">Your generated videos appear here.</div>}
                {projects.map((project) => (
                  <div key={project.id} className="rounded-xl border border-white/8 bg-slate-950/35 p-3">
                    <div className="truncate text-xs font-semibold text-slate-200">{project.fileName}</div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500">
                      <span>{project.language === "te" ? "Telugu" : "Hindi"} · {project.segmentCount} lines</span>
                      <span className="tnum">{formatClock(project.duration, false)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </aside>
        </div>

        <footer className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-white/8 pt-6 text-xs text-slate-500">
          <span>DubSync Studio · Multi-video queue · Telugu, Hindi &amp; Both</span>
          <span>Sequential batch conversion · exact-duration MP4s</span>
        </footer>
      </div>
    </main>
  );
}
