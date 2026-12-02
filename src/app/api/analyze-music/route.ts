import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUDIO_RATE, ffmpegNumber, runFfmpeg } from "@/lib/ffmpeg";

/** Must match the sample rate the analyzer's FFT/pitch math assumes. */
const ANALYSIS_RATE = 16000;
import { analyzeBackgroundMusic, bestFingerprintWindow, type MusicAnalysis } from "@/lib/music-analysis";
import { isUploadLike, safeExtension, saveUpload } from "@/lib/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 240;

const MAX_ANALYSIS_SECONDS = 1500;

function auddToken(): string | undefined {
  return process.env.AUDD_API_KEY?.trim() || undefined;
}

function toFloat32(buffer: Buffer): Float32Array {
  const count = Math.floor(buffer.length / 4);
  const pcm = new Float32Array(count);
  new Uint8Array(pcm.buffer).set(buffer.subarray(0, count * 4));
  return pcm;
}

async function identifyWithAudD(workDir: string, mp3Path: string, analysis: MusicAnalysis): Promise<MusicAnalysis["identification"]> {
  const token = auddToken();
  const unknown = { engine: "audd" as const, title: null, artist: null, album: null, label: null, timecode: null, link: null };
  if (!token) return { ...analysis.identification };
  try {
    const audio = await readFile(mp3Path);
    const form = new FormData();
    form.append("api_token", token);
    form.append("return", "apple_music,spotify");
    form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/mpeg" }), "excerpt.mp3");
    const response = await fetch("https://api.audd.io/", { method: "POST", body: form, signal: AbortSignal.timeout(45_000) });
    if (!response.ok) return { ...unknown };
    const data = (await response.json()) as {
      status?: string;
      result?: {
        title?: string;
        artist?: string;
        album?: string;
        label?: string;
        timecode?: string;
        song_link?: string;
        apple_music?: { url?: string };
        spotify?: { external_urls?: { spotify?: string } };
      } | null;
    };
    if (data.status !== "success" || !data.result) return { ...unknown };
    return {
      engine: "audd",
      title: data.result.title ?? null,
      artist: data.result.artist ?? null,
      album: data.result.album ?? null,
      label: data.result.label ?? null,
      timecode: data.result.timecode ?? null,
      link: data.result.song_link ?? data.result.apple_music?.url ?? data.result.spotify?.external_urls?.spotify ?? null,
    };
  } catch (error) {
    console.warn("Music recognition provider failed:", error);
    return { ...unknown };
  }
}

export async function POST(request: Request) {
  let workDir: string | null = null;
  try {
    const form = await request.formData();
    const audio = form.get("audio");
    const video = form.get("video");
    const upload = isUploadLike(audio) ? audio : isUploadLike(video) ? video : null;
    if (!upload) return Response.json({ error: "Send the extracted audio or the source video." }, { status: 400 });

    workDir = await mkdtemp(path.join(os.tmpdir(), "dub-analyze-"));
    let sourcePath: string;
    if (isUploadLike(audio) && /\.(wav)$/i.test(audio.name ?? "")) {
      sourcePath = path.join(workDir, "source.wav");
    } else {
      sourcePath = path.join(workDir, `source${safeExtension(upload.name ?? "", [".wav", ".mp3", ".m4a", ".mp4", ".mov", ".webm", ".mkv"], ".wav")}`);
    }
    await saveUpload(upload, sourcePath);

    // The analyzer's FFT bins, frame rate and pitch classes are all defined for
    // ANALYSIS_RATE; decoding at any other rate would skew BPM and key.
    const pcmPath = path.join(workDir, "analysis.pcm");
    await runFfmpeg([
      "-y",
      "-i",
      sourcePath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(ANALYSIS_RATE),
      "-t",
      String(MAX_ANALYSIS_SECONDS),
      "-f",
      "f32le",
      pcmPath,
    ]);
    const raw = await readFile(pcmPath);
    if (raw.length < ANALYSIS_RATE * 4) {
      return Response.json({ error: "The clip is shorter than one second, so background music cannot be analysed." }, { status: 422 });
    }
    const pcm = toFloat32(raw);
    const duration = pcm.length / ANALYSIS_RATE;
    const analysis = analyzeBackgroundMusic(pcm, duration);

    // Excerpt for commercial fingerprinting (also useful for the user's own search).
    const window = bestFingerprintWindow(analysis, duration);
    const excerptPath = path.join(workDir, "excerpt.mp3");
    await runFfmpeg([
      "-y",
      "-ss",
      ffmpegNumber(window.start),
      "-t",
      ffmpegNumber(window.length),
      "-i",
      sourcePath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-b:a",
      "160k",
      excerptPath,
    ]);
    const excerpt = await readFile(excerptPath);

    const identification = await identifyWithAudD(workDir, excerptPath, analysis);
    const result: MusicAnalysis = { ...analysis, identification };

    return Response.json({
      analysis: result,
      excerpt: {
        start: Math.round(window.start * 100) / 100,
        length: Math.round(window.length * 100) / 100,
        base64: excerpt.toString("base64"),
      },
      provider: auddToken() ? "audd" : "none",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Music analysis failed.";
    console.error("Music analysis failed:", message);
    return Response.json({ error: message.slice(0, 400) }, { status: 500 });
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
