import { readFileSync, writeFileSync } from "node:fs";

/** Read an f32le mono PCM file into a Float32Array. */
export function readF32(pcmPath: string): Float32Array {
  const buf = readFileSync(pcmPath);
  const count = Math.floor(buf.length / 4);
  const out = new Float32Array(count);
  new Uint8Array(out.buffer).set(buf.subarray(0, count * 4));
  return out;
}

/** Write a Float32Array as an f32le mono PCM file. */
export function writeF32(pcmPath: string, samples: Float32Array): void {
  const buffer = Buffer.alloc(samples.length * 4);
  new Float32Array(buffer.buffer).set(samples);
  writeFileSync(pcmPath, buffer);
}

/**
 * Write a Float32Array as a mono 16-bit WAV. Unlike raw PCM, the WAV header
 * declares the sample rate, so ffmpeg can never misread the timing.
 */
export function writeWav(wavPath: string, samples: Float32Array, rate: number): void {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(value < 0 ? value * 0x8000 : value * 0x7fff), 44 + i * 2);
  }
  writeFileSync(wavPath, buffer);
}

export interface BedClip {
  pcm: Float32Array;
  /** Placement position in seconds (sample-accurate). */
  start: number;
  fadeInMs: number;
  fadeOutMs: number;
  gain: number;
}

export interface BedMusic {
  pcm: Float32Array;
  volume: number;
  fadeSeconds: number;
}

/**
 * Build the full-length audio bed by placing every voice clip at its exact
 * sample position. This replaces the old N-input ffmpeg `amix` graph, which
 * can randomly drop a line under load. Mixing in code is deterministic and
 * sample-accurate: no line can ever go missing.
 */
export function mixBed(
  durationSeconds: number,
  rate: number,
  clips: BedClip[],
  music: BedMusic | null,
  voiceVolume: number,
): Float32Array {
  const total = Math.ceil((durationSeconds + 0.6) * rate);
  const bed = new Float32Array(total);

  for (const clip of clips) {
    const start = Math.max(0, Math.min(total, Math.floor(clip.start * rate)));
    if (start >= total) continue;
    const fadeIn = Math.max(1, Math.round((clip.fadeInMs * rate) / 1000));
    const fadeOut = Math.max(1, Math.round((clip.fadeOutMs * rate) / 1000));
    const gain = clip.gain * voiceVolume;
    const count = Math.min(clip.pcm.length, total - start);
    for (let j = 0; j < count; j += 1) {
      let window = 1;
      if (j < fadeIn) window *= j / fadeIn;
      const fromEnd = count - 1 - j;
      if (fromEnd < fadeOut) window *= Math.max(0, fromEnd / fadeOut);
      bed[start + j] += clip.pcm[j] * gain * window;
    }
  }

  if (music && music.volume > 0 && music.pcm.length > rate) {
    const fade = Math.max(1, Math.floor(music.fadeSeconds * rate));
    for (let i = 0; i < total; i += 1) {
      let window = 1;
      if (i < fade) window *= i / fade;
      const fromEnd = total - 1 - i;
      if (fromEnd < fade) window *= fromEnd / fade;
      bed[i] += music.pcm[i % music.pcm.length] * music.volume * window;
    }
  }

  // Soft limit: transparent below 0.94, gentle saturation above.
  for (let i = 0; i < total; i += 1) {
    const value = bed[i];
    const abs = Math.abs(value);
    if (abs < 0.94) continue;
    const over = abs - 0.94;
    bed[i] = Math.sign(value) * (0.94 + 0.055 * Math.tanh(over * 8));
  }
  return bed;
}
