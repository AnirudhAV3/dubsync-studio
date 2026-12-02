import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { synthesizeClips } from "@/lib/ai-services";
import { AUDIO_RATE, runFfmpeg } from "@/lib/ffmpeg";
import type { LanguageCode } from "@/lib/studio";
import { getVoiceProfile, isVoiceId } from "@/lib/voices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Measure clips with the same decoder used during render so sync math is exact. */
async function measureDurations(workDir: string, clips: Buffer[]): Promise<number[]> {
  const durations: number[] = [];
  for (let index = 0; index < clips.length; index += 1) {
    const mp3Path = path.join(workDir, `clip-${index}.mp3`);
    const pcmPath = path.join(workDir, `clip-${index}.pcm`);
    await writeFile(mp3Path, clips[index]);
    await runFfmpeg(["-y", "-i", mp3Path, "-vn", "-ac", "1", "-ar", String(AUDIO_RATE), "-f", "f32le", pcmPath]);
    const info = await stat(pcmPath);
    durations.push(Math.max(0.05, info.size / (AUDIO_RATE * 4)));
  }
  return durations;
}

export async function POST(request: Request) {
  let workDir: string | null = null;
  try {
    const body = (await request.json()) as { texts?: unknown; language?: string; voice?: string; ratePercent?: number };
    const language = body.language === "hi" || body.language === "te" ? (body.language as LanguageCode) : null;
    if (!language || !Array.isArray(body.texts) || !body.texts.length) {
      return Response.json({ error: "Provide translated lines and a language." }, { status: 400 });
    }
    const texts = body.texts.slice(0, 40).map((line) => String(line).slice(0, 2000).trim()).filter(Boolean);
    if (!texts.length) return Response.json({ error: "No text to speak." }, { status: 400 });
    const voice = isVoiceId(body.voice) ? body.voice : "young-male";
    const requestedRate = Number(body.ratePercent);
    const ratePercent = Number.isFinite(requestedRate) ? Math.max(-30, Math.min(20, requestedRate)) : undefined;
    const result = await synthesizeClips(texts, language, voice, ratePercent);
    if (result.clips.some((clip) => clip.length < 500)) {
      throw new Error("A voice clip was empty. Please check the translated text and retry.");
    }

    workDir = await mkdtemp(path.join(os.tmpdir(), "dub-measure-"));
    const durations = await measureDurations(workDir, result.clips);
    return Response.json({
      clips: result.clips.map((clip) => clip.toString("base64")),
      durations,
      engine: result.engine,
      voice: getVoiceProfile(result.voice).name,
      ratePercent: ratePercent ?? null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Voice generation failed.";
    return Response.json({ error: message.slice(0, 400) }, { status: 502 });
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
