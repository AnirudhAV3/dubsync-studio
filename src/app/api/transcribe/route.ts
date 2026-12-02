import { isUploadLike } from "@/lib/uploads";
import type { TranscriptSegment } from "@/lib/studio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type WhisperResponse = {
  text?: string;
  duration?: number;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
  words?: Array<{ word?: string; start?: number; end?: number }>;
};

export async function POST(request: Request) {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) {
    return Response.json({ error: "Cloud transcription is not configured. Browser AI is used instead." }, { status: 503 });
  }

  try {
    const form = await request.formData();
    const audio = form.get("audio");
    const duration = Number(form.get("duration") || 0);
    if (!isUploadLike(audio)) return Response.json({ error: "Missing audio file." }, { status: 400 });

    const upstream = new FormData();
    upstream.append("file", audio, audio.name || "audio.wav");
    upstream.append("model", process.env.OPENAI_TRANSCRIPTION_MODEL || "whisper-1");
    upstream.append("response_format", "verbose_json");
    upstream.append("timestamp_granularities[]", "segment");
    upstream.append("timestamp_granularities[]", "word");
    upstream.append("language", "en");

    const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: upstream,
      signal: AbortSignal.timeout(240_000),
    });
    if (!response.ok) {
      throw new Error(`Transcription returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const data = (await response.json()) as WhisperResponse;
    let segments: TranscriptSegment[] = (data.segments ?? [])
      .map((segment, index) => ({
        id: `cloud-${index}`,
        start: Number(segment.start ?? 0),
        end: Number(segment.end ?? 0),
        text: String(segment.text ?? "").trim(),
      }))
      .filter((segment) => segment.text && Number.isFinite(segment.start) && segment.end > segment.start);

    if (!segments.length && data.words?.length) {
      const groups: TranscriptSegment[] = [];
      let words: string[] = [];
      let start = 0;
      let end = 0;
      data.words.forEach((word, index) => {
        const token = String(word.word ?? "").trim();
        if (!token) return;
        if (!words.length) start = Number(word.start ?? 0);
        words.push(token);
        end = Number(word.end ?? start + 0.3);
        if (words.length >= 10 || /[.!?]$/.test(token) || index === data.words!.length - 1) {
          groups.push({ id: `cloud-words-${groups.length}`, start, end: Math.max(end, start + 0.3), text: words.join(" ") });
          words = [];
        }
      });
      segments = groups;
    }
    if (!segments.length && data.text?.trim()) {
      segments = [{ id: "cloud-full", start: 0, end: Math.max(1, duration || 5), text: data.text.trim() }];
    }
    if (!segments.length) throw new Error("No English speech was detected in the audio.");
    return Response.json({ segments, engine: "openai" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Transcription failed.";
    return Response.json({ error: message.slice(0, 400) }, { status: 502 });
  }
}
