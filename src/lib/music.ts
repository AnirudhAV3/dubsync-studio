import type { MusicPresetId } from "@/lib/studio";

const SAMPLE_RATE = 24_000;
const DURATION_SECONDS = 16;
const SAMPLE_COUNT = SAMPLE_RATE * DURATION_SECONDS;
const CHORD_SECONDS = 4;

type TrackConfig = {
  seed: number;
  chords: number[][];
  bell: number;
  pad: number;
  bass: number;
};

const TRACKS: Record<Exclude<MusicPresetId, "none">, TrackConfig> = {
  warm: {
    seed: 17,
    chords: [
      [60, 64, 67, 71],
      [57, 60, 64, 67],
      [53, 57, 60, 64],
      [55, 59, 62, 67],
    ],
    bell: 0.31,
    pad: 0.26,
    bass: 0.18,
  },
  glow: {
    seed: 41,
    chords: [
      [62, 65, 69, 72],
      [58, 62, 65, 69],
      [53, 57, 60, 65],
      [60, 64, 67, 72],
    ],
    bell: 0.19,
    pad: 0.3,
    bass: 0.14,
  },
  cinema: {
    seed: 83,
    chords: [
      [52, 59, 64, 67],
      [48, 55, 60, 64],
      [55, 62, 67, 71],
      [50, 57, 62, 66],
    ],
    bell: 0.36,
    pad: 0.25,
    bass: 0.21,
  },
};

function frequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function hashNoise(index: number, seed: number): number {
  const value = Math.sin(index * 12.9898 + seed * 78.233) * 43758.5453;
  return (value - Math.floor(value)) * 2 - 1;
}

function generatePcm(preset: Exclude<MusicPresetId, "none">): Float32Array {
  const config = TRACKS[preset];
  const pcm = new Float32Array(SAMPLE_COUNT);

  for (let chordIndex = 0; chordIndex < config.chords.length; chordIndex += 1) {
    const chord = config.chords[chordIndex];
    const startSample = chordIndex * CHORD_SECONDS * SAMPLE_RATE;
    const chordSamples = CHORD_SECONDS * SAMPLE_RATE;

    // Slow, breathing pad with a smooth loop-safe envelope.
    for (let noteIndex = 0; noteIndex < chord.length; noteIndex += 1) {
      const freq = frequency(chord[noteIndex] + (noteIndex === 0 ? 0 : 12));
      const phaseOffset = noteIndex * 0.71;
      for (let offset = 0; offset < chordSamples; offset += 1) {
        const t = offset / SAMPLE_RATE;
        const envelope = Math.pow(Math.sin((Math.PI * t) / CHORD_SECONDS), 1.55);
        const shimmer = 1 + 0.06 * Math.sin(2 * Math.PI * 0.22 * t + phaseOffset);
        const wave =
          Math.sin(2 * Math.PI * freq * t + phaseOffset) * 0.74 +
          Math.sin(2 * Math.PI * freq * 2 * t + phaseOffset * 2) * 0.13 +
          Math.sin(2 * Math.PI * freq * 3 * t + phaseOffset * 3) * 0.05;
        pcm[(startSample + offset) % SAMPLE_COUNT] += wave * envelope * shimmer * config.pad * 0.29;
      }
    }

    // Warm sub bass, one note per chord.
    const bassFreq = frequency(chord[0] - 12);
    for (let offset = 0; offset < chordSamples; offset += 1) {
      const t = offset / SAMPLE_RATE;
      const envelope = Math.pow(Math.sin((Math.PI * t) / CHORD_SECONDS), 2.1);
      const wave = Math.sin(2 * Math.PI * bassFreq * t) + 0.18 * Math.sin(2 * Math.PI * bassFreq * 2 * t);
      pcm[(startSample + offset) % SAMPLE_COUNT] += wave * envelope * config.bass;
    }

    // Gentle bell arpeggio.
    for (let step = 0; step < 8; step += 1) {
      const note = chord[[0, 1, 2, 3, 2, 1, 3, 2][step]] + 12;
      const freq = frequency(note);
      const bellStart = startSample + Math.floor(step * 0.5 * SAMPLE_RATE);
      const bellSamples = Math.floor(1.7 * SAMPLE_RATE);
      for (let offset = 0; offset < bellSamples; offset += 1) {
        const t = offset / SAMPLE_RATE;
        const envelope = Math.exp(-3.1 * t) * Math.min(1, t * 90);
        const wave =
          Math.sin(2 * Math.PI * freq * t) * 0.7 +
          Math.sin(2 * Math.PI * freq * 2.01 * t) * 0.18 +
          Math.sin(2 * Math.PI * freq * 3.98 * t) * 0.07;
        pcm[(bellStart + offset) % SAMPLE_COUNT] += wave * envelope * config.bell;
      }
    }

    // Quiet brushed pulse at the start of each bar.
    for (let beat = 0; beat < 4; beat += 1) {
      const tickStart = startSample + Math.floor(beat * SAMPLE_RATE);
      for (let offset = 0; offset < SAMPLE_RATE * 0.09; offset += 1) {
        const t = offset / SAMPLE_RATE;
        const envelope = Math.exp(-48 * t);
        const noise = hashNoise(tickStart + offset, config.seed);
        pcm[(tickStart + offset) % SAMPLE_COUNT] += noise * envelope * 0.045;
      }
    }
  }

  // Circular delays create a soft room tail without a seam at the loop point.
  const wet = new Float32Array(SAMPLE_COUNT);
  const delays = [
    { samples: Math.floor(0.17 * SAMPLE_RATE), gain: 0.18 },
    { samples: Math.floor(0.31 * SAMPLE_RATE), gain: 0.11 },
    { samples: Math.floor(0.53 * SAMPLE_RATE), gain: 0.055 },
  ];
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    const sample = pcm[i];
    for (const delay of delays) {
      wet[(i + delay.samples) % SAMPLE_COUNT] += sample * delay.gain;
    }
  }
  for (let i = 0; i < SAMPLE_COUNT; i += 1) pcm[i] += wet[i];

  let peak = 0;
  for (let i = 0; i < SAMPLE_COUNT; i += 1) peak = Math.max(peak, Math.abs(pcm[i]));
  const gain = peak > 0 ? 0.62 / peak : 1;
  const fadeSamples = Math.floor(0.035 * SAMPLE_RATE);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    const edgeFade = Math.min(1, i / fadeSamples, (SAMPLE_COUNT - i - 1) / fadeSamples);
    pcm[i] = Math.tanh(pcm[i] * gain * 1.1) * Math.max(0, edgeFade);
  }
  return pcm;
}

export function generateMusicWav(preset: MusicPresetId | "custom"): Buffer | null {
  if (preset === "none" || preset === "custom") return null;
  const pcm = generatePcm(preset in TRACKS ? (preset as Exclude<MusicPresetId, "none">) : "warm");
  const dataBytes = SAMPLE_COUNT * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767), 44 + i * 2);
  }
  return wav;
}
