import { generateMusicWav } from "@/lib/music";
import { MUSIC_PRESETS, type MusicPresetId } from "@/lib/studio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const requested = new URL(request.url).searchParams.get("preset") ?? "warm";
  const valid = MUSIC_PRESETS.some((preset) => preset.id === requested && preset.id !== "none");
  const preset = valid ? (requested as MusicPresetId) : "warm";
  const wav = generateMusicWav(preset);
  if (!wav) return Response.json({ error: "This preset has no audio." }, { status: 404 });
  return new Response(new Uint8Array(wav), {
    headers: {
      "Content-Type": "audio/wav",
      "Content-Length": String(wav.length),
      "Cache-Control": "public, max-age=86400",
      "Content-Disposition": `inline; filename="${preset}-loop.wav"`,
    },
  });
}
