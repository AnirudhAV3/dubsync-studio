import { getSecret, maskSecret, setSecret } from "@/lib/settings";
import { providerStatus } from "@/lib/tts-providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED = new Set(["google", "elevenlabs", "openai"]);

export async function GET() {
  const providers = await providerStatus();
  const openai = await getSecret("openai");
  return Response.json({
    providers,
    realVoiceActive: providers.some((provider) => provider.available && provider.real),
    openaiKeyHint: openai ? maskSecret(openai) : null,
    fromEnv: Boolean(process.env.OPENAI_API_KEY || process.env.GOOGLE_TTS_API_KEY || process.env.ELEVENLABS_API_KEY),
  });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { provider?: string; key?: string };
    const provider = String(body.provider ?? "");
    if (!ALLOWED.has(provider)) {
      return Response.json({ error: "Choose Google, ElevenLabs, or OpenAI." }, { status: 400 });
    }
    const key = String(body.key ?? "").trim();
    if (key.length > 400) return Response.json({ error: "That key looks too long." }, { status: 400 });
    if (key && key.length < 12) return Response.json({ error: "That key looks too short." }, { status: 400 });
    await setSecret(provider, key);
    const providers = await providerStatus();
    return Response.json({
      ok: true,
      providers,
      realVoiceActive: providers.some((entry) => entry.available && entry.real),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save the key.";
    return Response.json({ error: message.slice(0, 300) }, { status: 500 });
  }
}
