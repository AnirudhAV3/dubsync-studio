import { copyFile, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { db } from "@/db";
import { dubProjects, type StoredDubSegment } from "@/db/schema";
import { AUDIO_RATE, atempoChain, ffmpegNumber, measureAudioDurationSeconds, probeMediaInfo, runFfmpeg } from "@/lib/ffmpeg";
import { mixBed, readF32, writeWav } from "@/lib/audio-mix";
import { generateMusicWav } from "@/lib/music";
import { computeDubWindows, type RenderPlan } from "@/lib/studio";
import { cleanFileName, isUploadLike, safeExtension, saveUpload } from "@/lib/uploads";
import { createJob, failJob, finishJob, updateJob } from "@/lib/render-jobs";
import { randomUUID } from "node:crypto";
import { findStoredById } from "@/lib/video-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_VIDEO_BYTES = 250 * 1024 * 1024;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizePlan(raw: unknown): RenderPlan {
  const body = (raw ?? {}) as Partial<RenderPlan>;
  const duration = clamp(body.duration, 0.3, 1800, 10);
  const language = body.language === "hi" ? "hi" : "te";
  const preset = String(body.musicPreset ?? "none") as RenderPlan["musicPreset"];
  const musicPreset: RenderPlan["musicPreset"] =
    preset === "custom" || preset === "warm" || preset === "glow" || preset === "cinema" ? preset : "none";
  const segments = (Array.isArray(body.segments) ? body.segments : []).slice(0, 120).map((item, index) => {
    const segment = item as RenderPlan["segments"][number];
    const start = clamp(segment?.start, 0, duration, 0);
    const end = clamp(segment?.end, start + 0.1, duration, Math.min(duration, start + 2));
    const windowStart = clamp(segment?.windowStart, 0, duration - 0.05, start);
    const windowEnd = clamp(segment?.windowEnd, windowStart + 0.08, duration, Math.min(duration, end));
    return {
      start,
      end,
      windowStart,
      windowEnd,
      english: String(segment?.english ?? "").slice(0, 1000),
      translated: String(segment?.translated ?? "").slice(0, 1000),
      clipDuration: clamp(segment?.clipDuration, 0.05, 600, 1),
      fit: clamp(segment?.fit, 0.1, 8, 1),
    };
  });
  if (!segments.length) throw new Error("No dubbed voice segments were supplied.");
  return {
    duration,
    language,
    voiceVolume: clamp(body.voiceVolume, 0, 2, 1),
    musicVolume: clamp(body.musicVolume, 0, 1, 0),
    musicPreset,
    ducking: Boolean(body.ducking),
    segments,
  };
}

export async function runRender(
  form: FormData,
  report: (percent: number, detail: string) => void,
  outputTarget: string,
): Promise<{ filePath: string; size: number; fileName: string; meta: Record<string, string> }> {
  let workDir: string | null = null;
  const started = Date.now();
  try {
    const storedId = String(form.get("videoStoreId") ?? "");
    const stored = storedId ? await findStoredById(storedId) : null;
    const rawVideo = form.get("video");
    const video: File | null = isUploadLike(rawVideo) ? rawVideo : null;
    if (!stored && !video) {
      throw new Error("The stored video is no longer available. Please select the video again.");
    }
    if (!stored && (video?.size ?? 0) > MAX_VIDEO_BYTES) {
      throw new Error("Video exceeds the 250 MB limit.");
    }
    const plan = normalizePlan(JSON.parse(String(form.get("plan") || "{}")));
    const clipCount = Math.floor(clamp(form.get("clipCount"), 1, 120, plan.segments.length));
    if (clipCount !== plan.segments.length) {
      throw new Error("Voice clips and transcript lines do not match. Please regenerate the dub.");
    }

    report(6, "Preparing video");
    workDir = await mkdtemp(path.join(os.tmpdir(), "dub-render-"));
    const videoExt = stored ? stored.ext : safeExtension(video!.name, [".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"], ".mp4");
    const videoPath = path.join(workDir, `source${videoExt}`);
    const outputPath = path.join(workDir, "dubbed.mp4");
    if (stored) {
      // The video is already on disk from the chunked upload; no re-upload needed.
      await copyFile(stored.path, videoPath);
    } else {
      await saveUpload(video!, videoPath);
    }

    // Convert every generated voice clip to a fixed PCM format so timing is exact.
    const clipPcms: string[] = [];
    const actualDurations: number[] = [];
    for (let index = 0; index < clipCount; index += 1) {
      const clip = form.get(`clip_${index}`);
      if (!isUploadLike(clip)) throw new Error(`Voice clip ${index + 1} is missing.`);
      const mp3Path = path.join(workDir, `voice-${index}.mp3`);
      const pcmPath = path.join(workDir, `voice-${index}.pcm`);
      await saveUpload(clip, mp3Path);
      await runFfmpeg(["-y", "-i", mp3Path, "-vn", "-ac", "1", "-ar", String(AUDIO_RATE), "-f", "f32le", pcmPath]);
      const info = await stat(pcmPath);
      const clipDuration = info.size / (AUDIO_RATE * 4);
      if (clipDuration < 0.05) throw new Error(`Voice clip ${index + 1} could not be decoded.`);
      clipPcms.push(pcmPath);
      actualDurations.push(clipDuration);
    }

    // The client's duration estimate can be shorter than the real video (odd
    // container metadata, audio-only estimates). Probe the actual container
    // length and treat it as the source of truth so the output is never
    // truncated before the video ends.
    report(16, "Measuring voice clips");
    const clientDuration = plan.duration;
    const media = await probeMediaInfo(videoPath).catch(() => ({ duration: 0, videoCodec: "", pixelFormat: "", copySafe: false }));
    const probed = media.duration;
    const outDuration = probed > 0.5 ? probed : clientDuration;
    plan.duration = outDuration;

    // Keep segments, clips and measured durations index-aligned.
    const order = plan.segments.map((segment, index) => index).sort((a, b) => plan.segments[a].start - plan.segments[b].start);
    const sortedSegments = order.map((index) => plan.segments[index]);
    const sortedClips = order.map((index) => clipPcms[index]);
    const sortedDurations = order.map((index) => actualDurations[index]);
    clipPcms.length = 0;
    clipPcms.push(...sortedClips);
    actualDurations.length = 0;
    actualDurations.push(...sortedDurations);
    plan.segments = sortedSegments;

    // Self-heal degenerate transcription timestamps (e.g. every line reported
    // at the same moment by the speech model). In that case there is no usable
    // timing information, so distribute the lines evenly across the video.
    const starts = plan.segments.map((segment) => segment.start);
    const startSpan = Math.max(...starts) - Math.min(...starts);
    const nearDuplicates = starts.filter((value, index) => index > 0 && Math.abs(value - starts[index - 1]) < 0.1).length;
    const degenerate =
      plan.segments.length >= 3 &&
      (startSpan < Math.max(2, outDuration * 0.06) || nearDuplicates > plan.segments.length * 0.4);
    if (degenerate) {
      console.warn(`Render: degenerate timestamps (span ${startSpan.toFixed(1)}s for ${plan.segments.length} lines) — spreading evenly.`);
      const slot = outDuration / plan.segments.length;
      plan.segments = plan.segments.map((segment, index) => {
        const start = slot * index + slot * 0.12;
        const end = Math.min(outDuration, start + Math.max(0.6, Math.min(slot * 0.72, sortedDurations[index] * 1.15)));
        return { ...segment, start, end: Math.max(start + 0.3, end) };
      });
    }

    // Always re-fit the windows here, using the measured clip lengths and the
    // probed video length. This makes the server the single source of truth
    // for placement, so a bad client estimate can never desync the dub.
    const refit = computeDubWindows(
      plan.segments.map((segment, index) => ({
        id: `refit-${index}`,
        start: segment.start,
        end: segment.end,
        text: segment.english,
        translation: segment.translated,
        clipDuration: actualDurations[index],
      })),
      outDuration,
      "natural",
    );
    plan.segments = refit.map((segment, index) => ({
      start: segment.start,
      end: segment.end,
      windowStart: segment.windowStart,
      windowEnd: segment.windowEnd,
      english: segment.text,
      translated: segment.translation,
      clipDuration: actualDurations[index],
      fit: segment.fit,
    }));
    const storedSegments: StoredDubSegment[] = plan.segments.map((segment, index) => {
      const windowLength = Math.max(0.08, segment.windowEnd - segment.windowStart);
      return {
        start: segment.start,
        end: segment.end,
        english: segment.english,
        translated: segment.translated,
        windowStart: segment.windowStart,
        windowEnd: segment.windowEnd,
        fit: actualDurations[index] / windowLength,
      };
    });

    // Optional music bed (the current UI ships without music, but the path
    // stays available): looped to the video length, mixed in code below.
    let musicSamples: Float32Array | null = null;
    const customMusic = form.get("music");
    const wantsMusic = plan.musicVolume > 0.001 && (plan.musicPreset !== "none" || isUploadLike(customMusic));
    if (wantsMusic) {
      let musicSource: string | null = null;
      if (isUploadLike(customMusic)) {
        musicSource = path.join(workDir, `music${safeExtension(customMusic.name ?? "", [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".webm", ".mp4"], ".mp3")}`);
        await saveUpload(customMusic, musicSource);
      } else {
        const wav = generateMusicWav(plan.musicPreset);
        if (wav) {
          musicSource = path.join(workDir, "music.wav");
          await writeFile(musicSource, wav);
        }
      }
      if (musicSource) {
        const musicPcm = path.join(workDir, "music.pcm");
        await runFfmpeg([
          "-y",
          "-stream_loop",
          "-1",
          "-i",
          musicSource,
          "-vn",
          "-ac",
          "1",
          "-ar",
          String(AUDIO_RATE),
          "-t",
          ffmpegNumber(plan.duration),
          "-f",
          "f32le",
          musicPcm,
        ]);
        musicSamples = readF32(musicPcm);
      }
    }

    // 1) Stretch every clip to its exact window length (one input per process,
    //    so a clip can never be dropped). Run a few in parallel for speed.
    report(34, "Fitting the dub to the timeline");
    const stretchedPaths: string[] = new Array(clipCount);
    const stretchQueue = Array.from({ length: clipCount }, (_, index) => index);
    const stretchWorkers = Array.from({ length: Math.min(3, clipCount) }, async () => {
      while (stretchQueue.length) {
        const index = stretchQueue.shift();
        if (index === undefined) break;
        const segment = plan.segments[index];
        const windowLength = Math.max(0.08, segment.windowEnd - segment.windowStart);
        const speed = actualDurations[index] / windowLength;
        const out = path.join(workDir!, `stretched-${index}.pcm`);
        await runFfmpeg([
          "-y",
          "-f", "f32le", "-ar", String(AUDIO_RATE), "-ac", "1",
          "-i", clipPcms[index],
          "-af", atempoChain(speed),
          "-f", "f32le",
          out,
        ]);
        stretchedPaths[index] = out;
      }
    });
    await Promise.all(stretchWorkers);
    const stretched = stretchedPaths;

    report(58, "Mixing the translated voice track");
    // 2) Deterministic, sample-accurate mix: place every stretched clip at
    //    its window start on a full-length bed. Replaces the old N-input
    //    ffmpeg amix graph, which could randomly drop a line under load.
    const bedSeconds = outDuration;
    const mixed = mixBed(
      bedSeconds,
      AUDIO_RATE,
      plan.segments.map((segment, index) => ({
        pcm: readF32(stretched[index]),
        start: segment.windowStart,
        fadeInMs: 12,
        fadeOutMs: 28,
        gain: 1,
      })),
      musicSamples ? { pcm: musicSamples, volume: plan.musicVolume, fadeSeconds: Math.min(0.8, outDuration / 3) } : null,
      plan.voiceVolume,
    );
    // WAV (header declares the rate) so the final mux can never mis-time it.
    const bedWavPath = path.join(workDir, "bed.wav");
    writeWav(bedWavPath, mixed, AUDIO_RATE);
    const bedInfo = await stat(bedWavPath);
    if (bedInfo.size < 44 + outDuration * AUDIO_RATE * 2 * 0.9) {
      throw new Error("The mixed audio bed is shorter than the video. Please try again.");
    }

    // Verify every voice window actually carries audio in the finished bed.
    let silentWindows = 0;
    plan.segments.forEach((segment, index) => {
      const from = Math.max(0, Math.floor(segment.windowStart * AUDIO_RATE));
      const to = Math.min(mixed.length, Math.floor(segment.windowEnd * AUDIO_RATE));
      if (to <= from) {
        silentWindows += 1;
        return;
      }
      let sum = 0;
      for (let sample = from; sample < to; sample += 1) sum += mixed[sample] * mixed[sample];
      const rms = Math.sqrt(sum / (to - from));
      if (rms < 0.001) {
        silentWindows += 1;
        console.warn(`Render warning: voice line ${index + 1} mixed silent at ${segment.windowStart.toFixed(1)}s`);
      }
    });

    // 3) Final encode in two passes: the audio track is encoded on its own at
    //    the exact video length, then attached to the picture.
    const duration = ffmpegNumber(outDuration);
    // Stream-copy the picture when it is already browser-friendly 8-bit H.264
    // in an MP4-family container: instant, lossless, same file size. Anything
    // else (HEVC, VP9, AV1, 10-bit) is converted to H.264 so it plays
    // everywhere. "veryfast / crf 23" keeps that file compact; the previous
    // "ultrafast / crf 20" setting produced files several times larger.
    const copyCompatible = [".mp4", ".m4v", ".mov"].includes(videoExt) && media.copySafe;
    const videoArgs = copyCompatible
      ? ["-c:v", "copy"]
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-profile:v", "high"];
    const aacPath = path.join(workDir, "final.aac");
    // Converting long or high-resolution video takes real time; allow for it.
    const encodeTimeoutMs = copyCompatible ? 300_000 : Math.min(45 * 60_000, Math.max(5 * 60_000, outDuration * 25_000));

    report(70, "Encoding the new voice track");
    await runFfmpeg(["-y", "-i", bedWavPath, "-vn", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-t", duration, aacPath]);

    report(72, copyCompatible ? "Attaching the voice to your video" : "Converting video for playback · 0%");
    let lastReported = -1;
    await runFfmpeg(
      [
        "-y",
        "-i", videoPath,
        "-i", aacPath,
        "-map", "0:v:0",
        "-map", "1:a:0",
        ...videoArgs,
        "-c:a", "copy",
        "-t", duration,
        "-map_metadata", "0",
        "-movflags", "+faststart",
        outputPath,
      ],
      encodeTimeoutMs,
      {
        onProgress: (seconds) => {
          const fraction = Math.max(0, Math.min(1, seconds / Math.max(0.1, outDuration)));
          const whole = Math.round(fraction * 100);
          if (whole === lastReported) return;
          lastReported = whole;
          report(
            72 + fraction * 22,
            copyCompatible ? "Attaching the voice to your video" : `Converting video for playback · ${whole}%`,
          );
        },
      },
    );

    // Sanity check: the new audio track must run the full length of the video.
    report(95, "Checking the finished video");
    const audioLength = await measureAudioDurationSeconds(outputPath).catch(() => 0);
    if (!(audioLength > 0) || Math.abs(audioLength - outDuration) > 0.75) {
      throw new Error(
        `The finished video's voice track is ${audioLength.toFixed(1)}s but the video is ${outDuration.toFixed(1)}s. Please generate again.`,
      );
    }

    const outputInfo = await stat(outputPath);
    if (outputInfo.size < 10_000) throw new Error("The rendered video is unexpectedly small.");
    const sourceName = stored ? stored.name : video!.name;

    try {
      await db.insert(dubProjects).values({
        fileName: sourceName.slice(0, 180),
        language: plan.language,
        duration: plan.duration,
        segmentCount: storedSegments.length,
        sourceMode: String(form.get("sourceMode") || "browser").slice(0, 24),
        engine: String(form.get("engine") || "keyless").slice(0, 24),
        musicPreset: plan.musicPreset,
        musicVolume: plan.musicVolume,
        voiceVolume: plan.voiceVolume,
        ducking: plan.ducking ? 1 : 0,
        transcriptPreview: storedSegments.map((segment) => segment.english).join(" ").slice(0, 500),
        segments: storedSegments,
        status: "rendered",
      });
    } catch (error) {
      console.warn("Render succeeded but session could not be saved:", error);
    }

    const safeName = cleanFileName(sourceName);
    const langSlug = plan.language === "te" ? "telugu" : "hindi";
    const rawVoice = String(form.get("voice") || "").replace(/[^a-z0-9-]/gi, "").toLowerCase().slice(0, 24);
    const outFileName = rawVoice ? `${safeName}-${langSlug}-${rawVoice}.mp4` : `${safeName}-${langSlug}-dub.mp4`;
    // Hand the file over on disk; it is streamed to the browser, never held
    // in memory.
    try {
      await rename(outputPath, outputTarget);
    } catch {
      await copyFile(outputPath, outputTarget);
    }
    report(98, "Finishing up");
    return {
      filePath: outputTarget,
      size: outputInfo.size,
      fileName: outFileName,
      meta: {
        "X-Render-Ms": String(Date.now() - started),
        "X-Output-Duration": outDuration.toFixed(3),
        "X-Silent-Windows": String(silentWindows),
        "X-Video-Mode": copyCompatible ? "copy" : "converted",
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Rendering failed.";
    console.error("Render failed:", message);
    throw error;
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}


/**
 * Job-based render. Large renders take longer than a single HTTP request is
 * allowed to stay open (which caused gateway 524s), so the work runs in the
 * background and the client polls /api/render/status for progress.
 */
export async function POST(request: Request) {
  try {
    const form = await request.formData();
    const storedId = String(form.get("videoStoreId") ?? "");
    const rawVideo = form.get("video");
    if (!storedId && !isUploadLike(rawVideo)) {
      return Response.json({ error: "Upload a video before rendering." }, { status: 400 });
    }
    const id = randomUUID();
    const jobDir = await mkdtemp(path.join(os.tmpdir(), "dub-job-"));
    createJob(id, jobDir);
    updateJob(id, { state: "working", percent: 4, detail: "Starting" });

    void (async () => {
      try {
        const result = await runRender(
          form,
          (percent, detail) => updateJob(id, { percent, detail }),
          path.join(jobDir, "output.mp4"),
        );
        finishJob(id, {
          outputPath: result.filePath,
          fileName: result.fileName,
          size: result.size,
          meta: result.meta,
        });
      } catch (error) {
        failJob(id, error instanceof Error ? error.message : "Rendering failed.");
      }
    })();

    return Response.json({ jobId: id });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Rendering failed.";
    return Response.json({ error: message.slice(0, 500) }, { status: 500 });
  }
}
