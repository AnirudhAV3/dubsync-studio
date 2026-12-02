import { synthesizeWithBestProvider } from "@/lib/tts-providers";
import type { LanguageCode } from "@/lib/studio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Synthesize a short sample so the user can confirm a real voice works. */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as { language?: string; voice?: string };
    const language: LanguageCode = body.language === "te" ? "te" : "hi";
    const voice = String(body.voice ?? "young-male");
    const sample = language === "te" ? "నమస్తే, ఇది నా కొత్త వాయిస్." : "नमस्ते, यह मेरी नई आवाज़ है।";
    const result = await synthesizeWithBestProvider(sample, language, voice);
    if (!result.clip.length) {
      return Response.json({ error: "The neural voice service could not be reached right now. Please try again in a moment.", provider: "keyless", real: false }, { status: 503 });
    }
    return Response.json({
      provider: result.provider,
      real: result.quality === "real",
      audio: result.clip.toString("base64"),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not test the voice.";
    return Response.json({ error: message.slice(0, 300) }, { status: 500 });
  }
}
