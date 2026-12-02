import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { atempoChain, runFfmpeg } from "@/lib/ffmpeg";
import { splitForSpeech, type LanguageCode } from "@/lib/studio";
import { getVoiceProfile } from "@/lib/voices";
import { synthesizeWithBestProvider } from "@/lib/tts-providers";

const VOICE_RATE = 24000;

const OPENAI_URL = "https://api.openai.com/v1";

function apiKey(): string | undefined {
  return process.env.OPENAI_API_KEY?.trim() || undefined;
}

export function hasOpenAI(): boolean {
  return Boolean(apiKey());
}

function languagePrompt(code: LanguageCode): string {
  return code === "te" ? "natural, conversational Telugu (తెలుగు)" : "natural, conversational Hindi (हिन्दी)";
}

async function fetchJson<T>(url: string, init: RequestInit, timeoutMs = 20_000): Promise<T> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new Error(`Service returned ${response.status}: ${detail}`);
  }
  return (await response.json()) as T;
}

function collectGoogleText(data: unknown, source: string): string {
  const values: string[] = [];
  const walk = (node: unknown, depth = 0) => {
    if (depth > 8 || !node) return;
    if (typeof node === "string") values.push(node);
    else if (Array.isArray(node)) node.forEach((entry) => walk(entry, depth + 1));
  };
  walk(data);
  const candidates = values
    .map((value) => value.trim())
    .filter(
      (value) =>
        value.length > 0 &&
        value !== source.trim() &&
        !/^[a-z]{2}(?:-[A-Za-z]{2})?$/.test(value) &&
        !/^[\d.]+$/.test(value),
    );
  return candidates[0] ?? "";
}

async function googleTranslate(text: string, language: LanguageCode): Promise<string> {
  const chunks = splitForSpeech(text, 450);
  const translated: string[] = [];
  for (const chunk of chunks) {
    const url = new URL("https://clients5.google.com/translate_a/t");
    url.searchParams.set("client", "dict-chrome-ex");
    url.searchParams.set("sl", "en");
    url.searchParams.set("tl", language);
    url.searchParams.set("q", chunk);
    const data = await fetchJson<unknown>(url.toString(), {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DubStudio/1.0)" },
    });
    let result = collectGoogleText(data, chunk);
    if (!result) {
      const fallbackUrl = new URL("https://api.mymemory.translated.net/get");
      fallbackUrl.searchParams.set("q", chunk);
      fallbackUrl.searchParams.set("langpair", `en|${language}`);
      const fallback = await fetchJson<{ responseData?: { translatedText?: string } }>(fallbackUrl.toString(), {});
      result = fallback.responseData?.translatedText?.trim() ?? "";
    }
    translated.push(result || chunk);
  }
  return translated.join(" ").replace(/\s+/g, " ").trim();
}

async function openAITranslate(
  texts: string[],
  language: LanguageCode,
  budgets?: Array<number | undefined>,
): Promise<string[] | null> {
  const key = apiKey();
  if (!key) return null;
  const numbered = texts
    .map((text, index) => {
      const seconds = budgets?.[index];
      const budget = seconds && seconds > 0 ? ` (speak this in about ${seconds.toFixed(1)} seconds)` : "";
      return `${index + 1}.${budget} ${text.replace(/\s+/g, " ").trim()}`;
    })
    .join("\n");
  const prompt = `You are a professional dubbing translator for video voice-over. Translate each numbered English narration line into ${languagePrompt(language)}.
Rules:
- Keep exactly the same number of lines and the same order.
- Each line has a time budget in seconds. Keep the spoken length close to that budget: prefer concise, natural wording over literal translation. Never pad.
- Preserve names, numbers and technical terms accurately.
- Use the surrounding lines for context so pronouns and terminology stay consistent.
- Natural spoken phrasing, no explanations, no romanization, no extra punctuation.
Return ONLY JSON: {"translations":["line 1","line 2"]}.

${numbered}`;
  try {
    const data = await fetchJson<{ choices?: Array<{ message?: { content?: string } }> }>(
      `${OPENAI_URL}/chat/completions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: process.env.OPENAI_TRANSLATION_MODEL || "gpt-4o-mini",
          temperature: 0.25,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }],
        }),
      },
      45_000,
    );
    const content = data.choices?.[0]?.message?.content;
    if (!content) return null;
    const parsed = JSON.parse(content) as { translations?: unknown };
    if (!Array.isArray(parsed.translations)) return null;
    const cleaned = parsed.translations.map((line) => String(line).trim());
    return cleaned.length === texts.length && cleaned.every(Boolean) ? cleaned : null;
  } catch (error) {
    console.warn("OpenAI translation unavailable, using keyless service:", error);
    return null;
  }
}

/** Natural Indic narration speed, in characters per second. */
const NATURAL_CHARS_PER_SECOND = 13;

/**
 * Conservative English condensation used only when a translated line is far
 * too long for its time budget. Removes filler, hedges and parentheticals
 * while keeping every factual word — the meaning stays intact.
 */
export function condenseEnglish(text: string): string {
  let value = ` ${text} `;
  value = value.replace(
    /\b(well|you know|actually|basically|literally|honestly|really|very|just|kind of|sort of|a little bit|in order to|the thing is|so then|and then|of course|i mean|remember that|keep in mind that)\b/gi,
    " ",
  );
  value = value.replace(/\([^)]{0,90}\)/g, " ");
  value = value.replace(/\s[-–—]\s[^.!?]{0,70}(?=[.!?])/g, " ");
  value = value.replace(/\b(\w+)(\s+\1)\b/gi, "$1");
  value = value.replace(/\s{2,}/g, " ").replace(/\s+([,.;:!?])/g, "$1").trim();
  // Never return something so short that it loses the sentence.
  if (Array.from(value).length < 12) return text.replace(/\s+/g, " ").trim();
  return value;
}

export async function translateSegments(
  texts: string[],
  language: LanguageCode,
  budgets?: Array<number | undefined>,
): Promise<{ translations: string[]; engine: "openai" | "keyless"; condensed: number }> {
  const clean = texts.map((text) => text.replace(/\s+/g, " ").trim());
  const ai = await openAITranslate(clean, language, budgets);
  if (ai) return { translations: ai, engine: "openai", condensed: 0 };

  const results = new Array<string>(clean.length);
  let cursor = 0;
  const firstPass = Array.from({ length: Math.min(3, clean.length) }, async () => {
    while (cursor < clean.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await googleTranslate(clean[index] || "…", language);
      } catch (error) {
        console.warn("Translation fallback failed:", error);
        results[index] = clean[index] || "…";
      }
    }
  });
  await Promise.all(firstPass);

  // Second pass: any line that cannot fit its time budget without an
  // unnatural speed-up is re-translated from a condensed English source.
  let condensed = 0;
  await Promise.all(
    results.map(async (translation, index) => {
      const budget = budgets?.[index];
      if (!budget || budget <= 0) return;
      const targetChars = budget * NATURAL_CHARS_PER_SECOND * 1.25;
      if (Array.from(translation).length <= targetChars) return;
      const shorter = condenseEnglish(clean[index] || "");
      if (shorter === clean[index]) return;
      try {
        const retry = await googleTranslate(shorter, language);
        const before = Array.from(translation).length;
        const after = Array.from(retry).length;
        // Keep the shorter version only when it is still substantive.
        if (after >= before * 0.45 && after < before * 0.94) {
          results[index] = retry;
          condensed += 1;
        }
      } catch {
        // Keep the original translation on failure.
      }
    }),
  );

  return { translations: results, engine: "keyless", condensed };
}

async function googleTtsChunk(text: string, language: LanguageCode): Promise<Buffer> {
  const url = new URL("https://translate.google.com/translate_tts");
  url.searchParams.set("ie", "UTF-8");
  url.searchParams.set("client", "tw-ob");
  url.searchParams.set("tl", language);
  url.searchParams.set("q", text);
  const response = await fetch(url.toString(), {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; DubStudio/1.0)" },
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Voice service returned ${response.status}`);
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("audio") && !type.includes("mpeg")) throw new Error("Voice service did not return audio");
  return Buffer.from(await response.arrayBuffer());
}

async function openAITtsChunk(
  text: string,
  language: LanguageCode,
  voice: string,
  direction: string,
): Promise<Buffer> {
  const key = apiKey();
  if (!key) throw new Error("No OpenAI key");
  const response = await fetch(`${OPENAI_URL}/audio/speech`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts",
      voice,
      input: text,
      response_format: "mp3",
      instructions: `Speak as ${direction}. Use clear, warm ${languagePrompt(language)} with a natural documentary narration pace.`,
    }),
    signal: AbortSignal.timeout(45_000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`OpenAI voice returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Real audible voice shaping for the keyless Indic TTS fallback.
 * Uses a resample pitch shift (asetrate -> aresample -> atempo), which moves
 * BOTH pitch and formants — enough to carry a ~250 Hz female base into the
 * male range (0.6x -> ~150 Hz, 0.5x -> ~125 Hz) or lift it for kids.
 * The audio is first normalized to a known 24 kHz rate so the factor is exact.
 */
/**
 * Voice shaping + "studio polish" for the keyless Indic TTS.
 *
 * 1. Gentle resample pitch shift (pitch + formant move together, so the voice
 *    reads as a lower/higher natural voice rather than a slowed recording).
 *    The factor is kept mild on purpose — extreme shifts are what made the
 *    earlier voices sound synthetic.
 * 2. Broadcast polish: rumble filter, a touch of warmth and presence, gentle
 *    compression and loudness normalisation. This removes the flat, lifeless
 *    quality of raw TTS and makes lines sit together consistently.
 */
async function shapeKeylessVoice(buffer: Buffer, pitch: number, workDir: string, key: string): Promise<Buffer> {
  const inputPath = path.join(workDir, `${key}-in.mp3`);
  const normPath = path.join(workDir, `${key}-norm.wav`);
  const outputPath = path.join(workDir, `${key}-out.mp3`);
  await writeFile(inputPath, buffer);
  await runFfmpeg(["-y", "-i", inputPath, "-vn", "-ac", "1", "-ar", String(VOICE_RATE), normPath], 20_000);

  const shift = Math.abs(pitch - 1) >= 0.02;
  const targetRate = Math.max(1200, Math.min(48000, Math.round(VOICE_RATE * pitch)));
  const tempo = atempoChain(Math.max(0.5, Math.min(2, 1 / Math.max(0.02, pitch))));
  const chain = [
    ...(shift ? [`asetrate=${targetRate}`, `aresample=${VOICE_RATE}`, tempo] : []),
    // Polish
    "highpass=f=90",
    "equalizer=f=220:t=q:w=1.1:g=1.2",
    "equalizer=f=3100:t=q:w=1.3:g=2.2",
    "equalizer=f=6800:t=q:w=1.6:g=-1.5",
    "acompressor=threshold=0.09:ratio=2.6:attack=14:release=190:makeup=1.8",
    "alimiter=limit=0.95",
    "loudnorm=I=-16:TP=-1.5:LRA=11",
  ].join(",");

  await runFfmpeg(
    ["-y", "-i", normPath, "-af", chain, "-c:a", "libmp3lame", "-b:a", "160k", "-ar", "24000", outputPath],
    40_000,
  );
  return readFile(outputPath);
}

export async function synthesizeClips(
  texts: string[],
  language: LanguageCode,
  voiceId = "young-male",
  speakingRatePercent?: number,
): Promise<{ clips: Buffer[]; engine: string; voice: string; real: boolean }> {
  const profile = getVoiceProfile(voiceId);
  const clips: Buffer[] = new Array(texts.length);
  const workDir = await mkdtemp(path.join(os.tmpdir(), "dub-voice-"));
  let servedBy: string = "keyless";
  let real = false;
  let cursor = 0;
  try {
    const workers = Array.from({ length: Math.min(3, texts.length) }, async () => {
      while (cursor < texts.length) {
        const index = cursor;
        cursor += 1;
        const chunks = splitForSpeech(texts[index] || "\u2026", 180);
        const parts: Buffer[] = [];
        for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
          const chunk = chunks[chunkIndex];
          // Real neural voices first (Google Cloud / ElevenLabs / OpenAI).
          const result = await synthesizeWithBestProvider(chunk, language, voiceId, speakingRatePercent);
          if (result.quality === "real" && result.clip.length > 800) {
            parts.push(result.clip);
            servedBy = result.provider;
            real = true;
            continue;
          }
          // No key configured (or provider failed): built-in fallback.
          const raw = await googleTtsChunk(chunk, language);
          parts.push(await shapeKeylessVoice(raw, profile.pitch, workDir, `voice-${index}-${chunkIndex}`));
        }
        clips[index] = Buffer.concat(parts);
      }
    });
    await Promise.all(workers);
    return { clips, engine: real ? servedBy : "keyless", voice: profile.id, real };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
