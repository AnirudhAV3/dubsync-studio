/**
 * Voice profiles.
 *
 * `gender` selects a genuinely male or female neural speaker (Telugu: Mohan /
 * Shruti, Hindi: Madhur / Swara). `neuralPitchHz` and `neuralRate` only tune
 * age: there are no child Telugu/Hindi neural voices, so the boy and girl
 * profiles are the matching adult speaker pitched younger.
 *
 * `pitch` is used only by the last-resort fallback voice (a single female
 * speaker), where male profiles need a strong downward shift to read as male.
 */
export const VOICE_PROFILES = [
  {
    id: "young-male",
    name: "Young Male",
    description: "Real male voice · warm and clear",
    icon: "👨",
    gender: "male" as const,
    neuralPitchHz: 0,
    neuralRate: 0,
    pitch: 0.68,
    semitones: -1,
    googleGender: "MALE" as const,
    openaiVoice: "echo",
    aiDirection: "a young adult Indian man, warm, clear and energetic",
  },
  {
    id: "young-female",
    name: "Young Female",
    description: "Real female voice · friendly",
    icon: "👩",
    gender: "female" as const,
    neuralPitchHz: 0,
    neuralRate: 0,
    pitch: 1.0,
    semitones: 0,
    googleGender: "FEMALE" as const,
    openaiVoice: "coral",
    aiDirection: "a young adult Indian woman, warm, clear and friendly",
  },
  {
    id: "young-boy",
    name: "Young Boy",
    description: "Male voice pitched younger",
    icon: "🧒",
    gender: "male" as const,
    neuralPitchHz: 38,
    neuralRate: 4,
    pitch: 0.86,
    semitones: 4,
    googleGender: "MALE" as const,
    openaiVoice: "shimmer",
    aiDirection: "a young boy around 10 years old, lively and innocent",
  },
  {
    id: "young-girl",
    name: "Young Girl",
    description: "Female voice pitched younger",
    icon: "👧",
    gender: "female" as const,
    neuralPitchHz: 32,
    neuralRate: 3,
    pitch: 1.1,
    semitones: 3,
    googleGender: "FEMALE" as const,
    openaiVoice: "nova",
    aiDirection: "a young girl around 10 years old, cheerful and bright",
  },
  {
    id: "mature-male",
    name: "Mature Male",
    description: "Real male voice · deeper, slower",
    icon: "🧔",
    gender: "male" as const,
    neuralPitchHz: -14,
    neuralRate: -5,
    pitch: 0.6,
    semitones: -4,
    googleGender: "MALE" as const,
    openaiVoice: "onyx",
    aiDirection: "a mature Indian man around 45 years old, deep and grounded",
  },
  {
    id: "mature-female",
    name: "Mature Female",
    description: "Real female voice · calm, lower",
    icon: "👩‍🦳",
    gender: "female" as const,
    neuralPitchHz: -16,
    neuralRate: -4,
    pitch: 0.93,
    semitones: -2,
    googleGender: "FEMALE" as const,
    openaiVoice: "shimmer",
    aiDirection: "a mature Indian woman around 45 years old, calm and elegant",
  },
] as const;

export type VoiceId = (typeof VOICE_PROFILES)[number]["id"];
export type VoiceProfile = (typeof VOICE_PROFILES)[number];

export function getVoiceProfile(id: string | undefined): VoiceProfile {
  return VOICE_PROFILES.find((voice) => voice.id === id) ?? VOICE_PROFILES[0];
}

export function isVoiceId(value: unknown): value is VoiceId {
  return typeof value === "string" && VOICE_PROFILES.some((voice) => voice.id === value);
}
