import { EDGE_VOICES, edgeAvailable, edgeSynthesize, markEdgeResult } from "@/lib/edge-tts";
import { getSecret } from "@/lib/settings";
import type { LanguageCode } from "@/lib/studio";
import { getVoiceProfile, type VoiceProfile } from "@/lib/voices";

export type ProviderId = "google" | "elevenlabs" | "openai" | "edge" | "keyless";

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  google: "Google Cloud Neural",
  elevenlabs: "ElevenLabs",
  openai: "OpenAI Neural",
  edge: "Microsoft Neural (real voices, no key)",
  keyless: "Basic fallback voice",
};

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  available: boolean;
  real: boolean;
  note: string;
}

const GOOGLE_LOCALES: Record<LanguageCode, string> = { hi: "hi-IN", te: "te-IN" };
const ELEVEN_LANG: Record<LanguageCode, string> = { hi: "Hindi", te: "Telugu" };

// Well-known ElevenLabs preset voices.
const ELEVEN_VOICES: Record<string, string> = {
  "young-male": "pNInz6obpgDQGcFmaJgB",
  "young-female": "EXAVITQu4vr4xnSDxMaL",
  "young-boy": "TxGEqnHWrfWFTfGW9XjX",
  "young-girl": "AZnzlk1XvdvUeBnXmlld",
  "mature-male": "VR6AewLTigWG4xSOukaG",
  "mature-female": "21m00Tcm4TlvDq8ikWAM",
};

const googleVoiceCache = new Map<string, { name: string; gender: string }[]>();

async function googleVoices(locale: string, key: string): Promise<{ name: string; gender: string }[]> {
  const cached = googleVoiceCache.get(locale);
  if (cached) return cached;
  try {
    const response = await fetch(`https://texttospeech.googleapis.com/v1/voices?languageCode=${locale}&key=${key}`, {
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
    if (!response.ok) return [];
    const data = (await response.json()) as { voices?: Array<{ name?: string; ssmlGender?: string; languageCodes?: string[] }> };
    const voices = (data.voices ?? [])
      .filter((voice) => voice.name && voice.languageCodes?.includes(locale))
      .map((voice) => ({ name: String(voice.name), gender: String(voice.ssmlGender ?? "FEMALE") }));
    googleVoiceCache.set(locale, voices);
    return voices;
  } catch {
    return [];
  }
}

/** Prefer the highest quality voice family available for the locale. */
function pickGoogleVoice(voices: { name: string; gender: string }[], gender: "MALE" | "FEMALE"): string | null {
  const matches = voices.filter((voice) => voice.gender === gender);
  const pool = matches.length ? matches : voices;
  if (!pool.length) return null;
  const rank = (name: string) =>
    /chirp/i.test(name) ? 0 : /neural2/i.test(name) ? 1 : /wavenet/i.test(name) ? 2 : /standard/i.test(name) ? 3 : 4;
  return [...pool].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))[0].name;
}

export async function providerStatus(): Promise<ProviderStatus[]> {
  const [google, elevenlabs, openai, edge] = await Promise.all([
    getSecret("google"),
    getSecret("elevenlabs"),
    getSecret("openai"),
    edgeAvailable(),
  ]);
  return [
    { id: "google", label: PROVIDER_LABELS.google, available: Boolean(google), real: true, note: "Your Google Cloud key · neural Telugu & Hindi" },
    { id: "elevenlabs", label: PROVIDER_LABELS.elevenlabs, available: Boolean(elevenlabs), real: true, note: "Your ElevenLabs key · multilingual voices" },
    { id: "openai", label: PROVIDER_LABELS.openai, available: Boolean(openai), real: true, note: "Your OpenAI key · neural speech" },
    { id: "edge", label: PROVIDER_LABELS.edge, available: edge, real: true, note: "Real male & female Telugu and Hindi speakers · built in" },
    { id: "keyless", label: PROVIDER_LABELS.keyless, available: true, real: false, note: "Last resort if every neural voice is unreachable" },
  ];
}

/** Built-in neural voice: a real male or female native speaker, no key. */
async function edgeTts(text: string, language: LanguageCode, profile: VoiceProfile, ratePercent: number): Promise<Buffer> {
  const voice = EDGE_VOICES[language][profile.gender];
  try {
    const clip = await edgeSynthesize({ voice, text, pitchHz: profile.neuralPitchHz, ratePercent });
    markEdgeResult(true);
    return clip;
  } catch (error) {
    markEdgeResult(false);
    throw error;
  }
}

async function googleTts(text: string, language: LanguageCode, profile: VoiceProfile, key: string): Promise<Buffer> {
  const locale = GOOGLE_LOCALES[language];
  const gender: "MALE" | "FEMALE" = profile.googleGender;
  const voices = await googleVoices(locale, key);
  const name = pickGoogleVoice(voices, gender);
  const response = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(45_000),
    cache: "no-store",
    body: JSON.stringify({
      input: { text },
      voice: { languageCode: locale, ssmlGender: gender, ...(name ? { name } : {}) },
      audioConfig: {
        audioEncoding: "MP3",
        speakingRate: 1.0,
        pitch: profile.semitones,
        sampleRateHertz: 24000,
      },
    }),
  });
  if (!response.ok) throw new Error(`Google TTS ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const data = (await response.json()) as { audioContent?: string };
  if (!data.audioContent) throw new Error("Google TTS returned no audio.");
  return Buffer.from(data.audioContent, "base64");
}

async function elevenTts(text: string, language: LanguageCode, profile: VoiceProfile, key: string): Promise<Buffer> {
  const voiceId = ELEVEN_VOICES[profile.id] ?? ELEVEN_VOICES["young-female"];
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(60_000),
    cache: "no-store",
    body: JSON.stringify({
      text,
      model_id: "eleven_multilingual_v2",
      language_code: language === "hi" ? "hi" : "te",
      voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.1, use_speaker_boost: true },
    }),
  });
  if (!response.ok) {
    // `language_code` is only accepted on some models/plans — retry without it.
    const retry = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(60_000),
      cache: "no-store",
      body: JSON.stringify({
        text,
        model_id: "eleven_multilingual_v2",
        voice_settings: { stability: 0.45, similarity_boost: 0.8 },
      }),
    });
    if (!retry.ok) throw new Error(`ElevenLabs ${retry.status}: ${(await retry.text()).slice(0, 200)}`);
    return Buffer.from(await retry.arrayBuffer());
  }
  return Buffer.from(await response.arrayBuffer());
}

async function openaiTts(text: string, language: LanguageCode, profile: VoiceProfile, key: string): Promise<Buffer> {
  const languageName = language === "te" ? "Telugu (తెలుగు)" : "Hindi (हिन्दी)";
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(60_000),
    cache: "no-store",
    body: JSON.stringify({
      model: process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts",
      voice: profile.openaiVoice,
      input: text,
      response_format: "mp3",
      instructions: `Speak as ${profile.aiDirection}. Speak ${languageName} clearly and naturally, like a professional narrator. Never read romanization — read the native script.`,
    }),
  });
  if (!response.ok) throw new Error(`OpenAI TTS ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return Buffer.from(await response.arrayBuffer());
}

export interface ProviderOrderResult {
  provider: ProviderId;
  quality: "real" | "fallback";
  clip: Buffer;
}

/**
 * Try providers in quality order. Any failure is isolated per chunk so a voice
 * is always produced; the caller is told which provider actually served it.
 */
export async function synthesizeWithBestProvider(
  text: string,
  language: LanguageCode,
  voiceId: string,
  speakingRatePercent?: number,
): Promise<ProviderOrderResult> {
  const profile = getVoiceProfile(voiceId);
  const [google, elevenlabs, openai] = await Promise.all([
    getSecret("google"),
    getSecret("elevenlabs"),
    getSecret("openai"),
  ]);

  const attempts: Array<{ id: ProviderId; run: () => Promise<Buffer> }> = [];
  if (google) attempts.push({ id: "google", run: () => googleTts(text, language, profile, google) });
  if (elevenlabs) attempts.push({ id: "elevenlabs", run: () => elevenTts(text, language, profile, elevenlabs) });
  if (openai) attempts.push({ id: "openai", run: () => openaiTts(text, language, profile, openai) });
  // Always available as the built-in real voice (no key needed).
  // `speakingRatePercent` comes from the smart pace controller; it rules out
  // post-processing speed changes, so the delivery stays natural.
  const rate = Number.isFinite(speakingRatePercent)
    ? Math.max(-30, Math.min(20, Number(speakingRatePercent)))
    : profile.neuralRate;
  attempts.push({ id: "edge", run: () => edgeTts(text, language, profile, rate) });

  for (const attempt of attempts) {
    try {
      const clip = await attempt.run();
      if (clip.length > 800) return { provider: attempt.id, quality: "real", clip };
    } catch (error) {
      console.warn(`TTS provider ${attempt.id} failed:`, error instanceof Error ? error.message : error);
    }
  }
  return { provider: "keyless", quality: "fallback", clip: Buffer.alloc(0) };
}

export function providerLabel(id: ProviderId): string {
  return PROVIDER_LABELS[id] ?? PROVIDER_LABELS.keyless;
}

export function elevenLanguageName(language: LanguageCode): string {
  return ELEVEN_LANG[language];
}
