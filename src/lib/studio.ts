export const LANGUAGES = [
  {
    code: "te" as const,
    name: "Telugu",
    native: "తెలుగు",
    short: "TE",
    description: "Warm, clear Indian voice",
    accent: "from-orange-400 to-amber-300",
  },
  {
    code: "hi" as const,
    name: "Hindi",
    native: "हिन्दी",
    short: "HI",
    description: "Warm, clear Indian voice",
    accent: "from-fuchsia-400 to-rose-300",
  },
];

export type LanguageCode = (typeof LANGUAGES)[number]["code"];
export type LanguageSelection = LanguageCode | "both";

export function targetLanguagesFor(selection: LanguageSelection): LanguageCode[] {
  return selection === "both" ? ["te", "hi"] : [selection];
}

export function languageSelectionLabel(selection: LanguageSelection): string {
  if (selection === "both") return "Telugu & Hindi";
  return selection === "te" ? "Telugu" : "Hindi";
}

/**
 * Measured speaking speed of the neural voices at their default rate, and the
 * speed that sounds unhurried to a listener. These numbers drive the smart
 * pace controller: the voice is slowed at generation time rather than
 * time-stretched afterwards, which keeps it sounding human.
 */
export const SPEECH_PACE: Record<LanguageCode, { naturalCharsPerSecond: number; comfortableCharsPerSecond: number }> = {
  hi: { naturalCharsPerSecond: 9.5, comfortableCharsPerSecond: 8.2 },
  te: { naturalCharsPerSecond: 12.4, comfortableCharsPerSecond: 10.4 },
};

/**
 * Pick ONE speaking rate for the whole video.
 *
 * The goal is audio that never has to be sped up afterwards:
 *  - If the script comfortably fits its time, slow the voice down for an
 *    unhurried delivery and let the spare time become pauses.
 *  - If it only fits at the voice's normal speed, use the exact rate that
 *    fills the time, so no post-processing compression is needed.
 *  - If it cannot fit even at normal speed, keep the natural rate and let the
 *    planner compress gently; a rushed voice is never chosen on purpose.
 */
export function chooseSpeakingRate(
  language: LanguageCode,
  totalChars: number,
  availableSeconds: number,
  _videoSeconds: number,
): { ratePercent: number; reason: string; fitsNaturally: boolean } {
  const pace = SPEECH_PACE[language];
  const chars = Math.max(1, totalChars);
  const available = Math.max(1, availableSeconds);
  const neededCharsPerSecond = chars / available;

  if (neededCharsPerSecond <= pace.comfortableCharsPerSecond) {
    const rate = Math.round((pace.comfortableCharsPerSecond / pace.naturalCharsPerSecond - 1) * 100);
    const clamped = Math.max(-22, Math.min(0, rate));
    return {
      ratePercent: clamped,
      reason: clamped <= -3 ? `relaxed pace, slowed ${Math.abs(clamped)}% so nothing sounds rushed` : "natural speaking speed",
      fitsNaturally: true,
    };
  }

  if (neededCharsPerSecond <= pace.naturalCharsPerSecond) {
    const rate = Math.round((neededCharsPerSecond / pace.naturalCharsPerSecond - 1) * 100);
    const clamped = Math.max(-22, Math.min(0, rate));
    return {
      ratePercent: clamped,
      reason: clamped <= -2 ? `matched to your timeline, ${Math.abs(clamped)}% slower than default` : "natural speaking speed",
      fitsNaturally: true,
    };
  }

  return {
    ratePercent: 0,
    reason: "the translation is longer than the speech time, so it is fitted gently",
    fitsNaturally: false,
  };
}

export const MUSIC_PRESETS = [
  {
    id: "none" as const,
    name: "No music",
    detail: "Clean dubbed voice only",
    emoji: "🔇",
  },
  {
    id: "warm" as const,
    name: "Warm Horizon",
    detail: "Soft keys · hopeful",
    emoji: "🌅",
  },
  {
    id: "glow" as const,
    name: "Focus Glow",
    detail: "Airy pad · calm",
    emoji: "✨",
  },
  {
    id: "cinema" as const,
    name: "Cinematic Bloom",
    detail: "Gentle bells · cinematic",
    emoji: "🎬",
  },
] as const;

export type MusicPresetId = (typeof MUSIC_PRESETS)[number]["id"];

export const SYNC_STRATEGIES = [
  {
    id: "natural" as const,
    name: "Natural (recommended)",
    detail: "One consistent pace for the whole video, using all available silence so the narration never sounds rushed.",
  },
  {
    id: "exact" as const,
    name: "Follow source timing",
    detail: "Hug the original English phrase timing more tightly. Can speed up long translations.",
  },
  {
    id: "tight" as const,
    name: "Keep the video length",
    detail: "Prioritise never exceeding the video length over pacing smoothness.",
  },
] as const;

export type SyncStrategy = (typeof SYNC_STRATEGIES)[number]["id"];

export interface TranscriptSegment {
  id: string;
  start: number;
  end: number;
  text: string;
}

export interface DubSegment extends TranscriptSegment {
  translation: string;
  clipDuration: number;
  windowStart: number;
  windowEnd: number;
  fit: number;
  clipBlob?: Blob;
  clipUrl?: string;
}

export interface RenderSegment {
  start: number;
  end: number;
  windowStart: number;
  windowEnd: number;
  english: string;
  translated: string;
  clipDuration: number;
  fit: number;
}

export interface RenderPlan {
  duration: number;
  language: LanguageCode;
  voiceVolume: number;
  musicVolume: number;
  musicPreset: MusicPresetId | "custom";
  ducking: boolean;
  segments: RenderSegment[];
}

export function formatClock(value: number, withHundredths = true): string {
  const safe = Math.max(0, Number.isFinite(value) ? value : 0);
  const minutes = Math.floor(safe / 60);
  const seconds = Math.floor(safe % 60);
  const hundredths = Math.floor((safe % 1) * 100);
  return `${minutes}:${String(seconds).padStart(2, "0")}${withHundredths ? `.${String(hundredths).padStart(2, "0")}` : ""}`;
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function languageName(code: LanguageCode): string {
  return LANGUAGES.find((item) => item.code === code)?.name ?? "Telugu";
}

export function splitForSpeech(text: string, maxLength = 180): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const chars = Array.from(clean);
  if (chars.length <= maxLength) return [clean];
  const pieces: string[] = [];
  let current = "";
  for (const sentence of clean.split(/(?<=[.!?।])\s+/u)) {
    const sentenceChars = Array.from(sentence);
    if (sentenceChars.length > maxLength) {
      for (let i = 0; i < sentenceChars.length; i += maxLength) {
        pieces.push(sentenceChars.slice(i, i + maxLength).join("").trim());
      }
    } else if (Array.from(`${current} ${sentence}`).length > maxLength) {
      if (current.trim()) pieces.push(current.trim());
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces.filter(Boolean);
}

export interface TimelinePlan {
  segments: Array<
    TranscriptSegment & {
      clipDuration: number;
      translation: string;
      windowStart: number;
      windowEnd: number;
      fit: number;
    }
  >;
  /** One consistent pace factor applied to the WHOLE video. */
  pace: number;
  /** True when the translation needed compression beyond the comfort cap. */
  tight: boolean;
  /** Seconds of silence available for breathing room. */
  slack: number;
}

const LEAD_IN = 0.18;
const TAIL = 0.22;
const MIN_GAP = 0.1;
/**
 * How long after its original phrase a dubbed line may finish before the
 * planner starts speeding speech up. Listeners forgive a line that runs a
 * little past the picture far more than they forgive rushed speech.
 */
const SYNC_TOLERANCE = 2.5;
/** Largest speed-up used purely to hold sync; gentle enough to stay natural. */
const GENTLE_MAX = 1.08;

/**
 * Global timeline planner ("smart pacing").
 *
 * Instead of fitting each line in isolation (which produced wild per-line
 * speed-ups and robotic delivery), this plans the whole video at once:
 *
 *  1. Measure every translated line's natural spoken length.
 *  2. Compute the total time available for speech (video length minus minimal
 *     lead-in, tail and inter-line gaps).
 *  3. Derive ONE pace factor used by every line, so the narration sounds
 *     consistent rather than jumping between fast and slow.
 *  4. Anchor each line on its original phrase, borrowing surrounding silence
 *     where it needs room, and never overlapping the previous line.
 *  5. If the whole narration is shorter than the video, lines keep their
 *     natural pace and the spare time becomes breathing room, not padding.
 */
export function computeDubWindows(
  segments: Array<TranscriptSegment & { clipDuration: number; translation: string }>,
  duration: number,
  strategy: SyncStrategy = "natural",
): Array<TranscriptSegment & { clipDuration: number; translation: string; windowStart: number; windowEnd: number; fit: number }> {
  return planTimeline(segments, duration, strategy).segments;
}

export function planTimeline(
  segments: Array<TranscriptSegment & { clipDuration: number; translation: string }>,
  duration: number,
  strategy: SyncStrategy = "natural",
): TimelinePlan {
  const total = Math.max(1, duration);
  const count = segments.length;
  if (!count) return { segments: [], pace: 1, tight: false, slack: 0 };

  const clips = segments.map((segment) => Math.max(0.2, segment.clipDuration));
  const natural = clips.reduce((sum, value) => sum + value, 0);
  const usable = Math.max(1, total - LEAD_IN - TAIL - MIN_GAP * Math.max(0, count - 1));
  const rawPace = natural / usable;

  /** Lay every line out at one shared pace. */
  const place = (pace: number) => {
    let cursor = LEAD_IN;
    const planned = segments.map((segment, index) => {
      const sourceStart = Math.max(0, Math.min(total, segment.start));
      const windowLength = Math.min(total - LEAD_IN - TAIL, clips[index] / pace);
      let windowStart = Math.max(cursor, sourceStart - Math.min(0.45, windowLength * 0.12), LEAD_IN - 0.12);
      const latestStart = total - TAIL - windowLength;
      if (windowStart > latestStart) windowStart = Math.max(0, latestStart);
      windowStart = Math.max(0, windowStart);
      const windowEnd = Math.min(total, windowStart + windowLength);
      cursor = windowEnd + MIN_GAP;
      return {
        ...segment,
        clipDuration: clips[index],
        windowStart,
        windowEnd,
        fit: clips[index] / Math.max(0.1, windowEnd - windowStart),
      };
    });
    return { planned };
  };

  // Natural delivery comes first. Speech is only compressed when the whole
  // narration genuinely cannot fit inside the video, and then every line gets
  // the same minimal factor. Lines may run a little past their original
  // phrase instead of being rushed to keep up with the picture.
  const pace = Math.max(1, rawPace);

  const result = place(pace);
  const used = clips.reduce((sum, clip) => sum + clip / pace, 0);
  const comfortMax = strategy === "tight" ? 1.2 : 1.32;
  return { segments: result.planned, pace, tight: rawPace > comfortMax, slack: Math.max(0, usable - used) };
}

export function parseManualTranscript(value: string, duration: number): TranscriptSegment[] {
  const lines = value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return [];

  const parseTime = (token: string): number => {
    const parts = token.split(":").map(Number);
    if (parts.some((part) => !Number.isFinite(part))) return Number.NaN;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return Number.NaN;
  };

  const timed = lines.map((line, index) => {
    const match = line.match(/^\s*\[?(\d+(?::\d+){1,2}(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?::\d+){1,2}(?:\.\d+)?)\]?\s*(.*)$/i);
    if (!match) return null;
    const start = parseTime(match[1]);
    const end = parseTime(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !match[3].trim()) return null;
    return { id: `manual-${index}`, start, end, text: match[3].trim() };
  });

  if (timed.every((line) => line !== null)) {
    return (timed as TranscriptSegment[])
      .filter((line) => line.start < duration)
      .map((line) => ({ ...line, end: Math.min(duration, line.end) }));
  }

  const weights = lines.map((line) => Math.max(1, line.split(/\s+/).filter(Boolean).length));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const usable = Math.max(1, duration - 0.4);
  let cursor = 0.15;
  return lines.map((line, index) => {
    const length = Math.max(0.7, (weights[index] / totalWeight) * usable * 0.9);
    const start = Math.min(duration - 0.1, cursor);
    const end = Math.min(duration, start + Math.max(0.4, length));
    cursor = end + 0.18;
    return { id: `manual-${index}`, start, end, text: line };
  });
}
