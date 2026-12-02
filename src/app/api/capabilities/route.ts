import { hasFfmpeg } from "@/lib/ffmpeg";
import { providerStatus } from "@/lib/tts-providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const providers = await providerStatus();
  const active = providers.find((provider) => provider.available && provider.real) ?? null;
  return Response.json({
    ffmpeg: hasFfmpeg(),
    openai: providers.find((provider) => provider.id === "openai")?.available ?? false,
    browserWhisper: true,
    audioDecode: "browser-first",
    providers,
    realVoiceActive: Boolean(active),
    activeVoiceProvider: active?.label ?? "Standard voice (no key)",
    languages: ["te", "hi"],
    maxUploadMb: 250,
  });
}
