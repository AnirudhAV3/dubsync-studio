import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runFfmpeg } from "@/lib/ffmpeg";
import { isUploadLike, safeExtension, saveUpload } from "@/lib/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_BYTES = 250 * 1024 * 1024;

export async function POST(request: Request) {
  let workDir: string | null = null;
  try {
    const form = await request.formData();
    const video = form.get("video");
    if (!isUploadLike(video)) return Response.json({ error: "Upload a video file first." }, { status: 400 });
    if ((video.size ?? 0) > MAX_BYTES) {
      return Response.json({ error: "Video is larger than 250 MB. Use a shorter clip." }, { status: 413 });
    }

    workDir = await mkdtemp(path.join(os.tmpdir(), "dub-audio-"));
    const inputPath = path.join(workDir, `input${safeExtension(video.name ?? "", [".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"], ".mp4")}`);
    const wavPath = path.join(workDir, "voice.wav");
    await saveUpload(video, inputPath);
    // Fallback only: bound the work tightly and decode just the first audio stream.
    await runFfmpeg(
      [
        "-y",
        "-threads",
        "2",
        "-i",
        inputPath,
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        wavPath,
      ],
      60_000,
    );
    const wav = await readFile(wavPath);
    if (wav.length < 1000) throw new Error("The uploaded video does not contain a usable audio track.");
    return new Response(new Uint8Array(wav), {
      headers: {
        "Content-Type": "audio/wav",
        "Content-Length": String(wav.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not extract the audio track.";
    const noAudio = /does not contain any stream|Output file #0 does not contain|Invalid data found/i.test(message);
    return Response.json(
      {
        error: noAudio
          ? "No audio track was found in this video. Paste the English transcript to continue."
          : `Audio extraction failed: ${message.slice(0, 300)}`,
      },
      { status: noAudio ? 422 : 500 },
    );
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
