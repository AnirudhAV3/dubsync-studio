export interface MusicSegment {
  start: number;
  end: number;
  kind: "music-only" | "under-speech";
  energy: number;
}

export interface MusicAnalysis {
  duration: number;
  hasMusic: boolean;
  confidence: number;
  musicRatio: number;
  segments: MusicSegment[];
  bpm: number | null;
  bpmConfidence: number;
  key: string | null;
  brightnessHz: number;
  bassRatio: number;
  loudnessDb: number;
  onsetDensity: number;
  stability: number;
  speechScore: number;
  musicScore: number;
  mood: string[];
  instruments: string[];
  trackName: string;
  identification: {
    engine: "dsp" | "audd";
    title: string | null;
    artist: string | null;
    album: string | null;
    label: string | null;
    timecode: string | null;
    link: string | null;
  };
}

const FRAME = 2048;
const HOP = 1024;
const FRAME_RATE = 16000 / HOP;

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curR = 1;
      let curI = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * curR - im[i + k + len / 2] * curI;
        const vi = re[i + k + len / 2] * curI + im[i + k + len / 2] * curR;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const nextR = curR * wr - curI * wi;
        curI = curR * wi + curI * wr;
        curR = nextR;
      }
    }
  }
}

interface FrameFeatures {
  time: number;
  rms: number;
  centroid: number;
  flatness: number;
  flux: number;
  bass: number;
  lowMid: number;
  mid: number;
  high: number;
  harmonicRatio: number;
  speechBand: number;
}

function analyzeFrames(pcm: Float32Array): FrameFeatures[] {
  const window = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const mag = new Float64Array(FRAME / 2);
  let previous = new Float64Array(FRAME / 2);
  const features: FrameFeatures[] = [];
  const binHz = 16000 / FRAME;
  const binOf = (hz: number) => Math.max(1, Math.min(mag.length - 1, Math.round(hz / binHz)));
  const bassLo = binOf(30);
  const bassHi = binOf(250);
  const lowMidHi = binOf(1000);
  const midHi = binOf(3000);
  const highHi = binOf(7500);
  const speechLo = binOf(200);

  const frameCount = Math.max(0, Math.floor((pcm.length - FRAME) / HOP) + 1);
  for (let f = 0; f < frameCount; f += 1) {
    const offset = f * HOP;
    let sumSq = 0;
    for (let i = 0; i < FRAME; i += 1) {
      const sample = pcm[offset + i] ?? 0;
      re[i] = sample * window[i];
      im[i] = 0;
      sumSq += sample * sample;
    }
    fft(re, im);

    let total = 0;
    let weighted = 0;
    let logSum = 0;
    let counted = 0;
    let bass = 0;
    let lowMid = 0;
    let mid = 0;
    let high = 0;
    let speechBand = 0;
    let flux = 0;
    for (let k = 1; k < mag.length; k += 1) {
      const m = Math.hypot(re[k], im[k]);
      mag[k] = m;
      const hz = k * binHz;
      total += m;
      weighted += m * hz;
      if (m > 1e-9) {
        logSum += Math.log(m);
        counted += 1;
      }
      flux += Math.max(0, m - previous[k]);
      if (k >= bassLo && k <= bassHi) bass += m;
      else if (k <= lowMidHi) lowMid += m;
      else if (k <= midHi) mid += m;
      else if (k <= highHi) high += m;
      if (k >= speechLo && k <= midHi) speechBand += m;
    }
    previous = mag.slice(0);

    // Harmonic ratio: energy captured by sharp spectral peaks vs broadband energy.
    let peakEnergy = 0;
    for (let k = bassLo; k < highHi; k += 1) {
      if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) {
        const local = (mag[k - 3] + mag[k - 2] + mag[k + 2] + mag[k + 3]) / 4 || 1e-9;
        if (mag[k] > local * 1.6) peakEnergy += mag[k];
      }
    }
    const bandTotal = bass + lowMid + mid + high || 1e-9;
    const arithmetic = total / Math.max(1, mag.length - 1);
    const geometric = counted ? Math.exp(logSum / counted) : 1e-9;

    features.push({
      time: offset / 16000,
      rms: Math.sqrt(sumSq / FRAME),
      centroid: total > 0 ? weighted / total : 0,
      flatness: arithmetic > 0 ? Math.min(1, geometric / arithmetic) : 0,
      flux,
      bass: bass / bandTotal,
      lowMid: lowMid / bandTotal,
      mid: mid / bandTotal,
      high: high / bandTotal,
      harmonicRatio: Math.min(1, peakEnergy / bandTotal),
      speechBand: speechBand / bandTotal,
    });
  }
  return features;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function modulationStrength(rmsSeries: number[], lowLag: number, highLag: number): number {
  const n = rmsSeries.length;
  if (n < highLag * 4) return 0;
  const mean = rmsSeries.reduce((a, b) => a + b, 0) / n;
  const centered = rmsSeries.map((value) => value - mean);
  const denom = centered.reduce((sum, value) => sum + value * value, 0) || 1;
  let best = 0;
  for (let lag = lowLag; lag <= highLag; lag += 1) {
    let acc = 0;
    for (let i = 0; i + lag < n; i += 1) acc += centered[i] * centered[i + lag];
    best = Math.max(best, acc / denom);
  }
  return Math.max(0, best);
}

function autocorrelation(series: number[], minLag: number, maxLag: number): number[] {
  const n = series.length;
  const mean = series.reduce((a, b) => a + b, 0) / n;
  const centered = series.map((value) => value - mean);
  const denom = centered.reduce((sum, value) => sum + value * value, 0);
  if (denom <= 0) return [];
  const scores: number[] = [];
  for (let lag = minLag; lag <= maxLag && lag < n; lag += 1) {
    let acc = 0;
    for (let i = 0; i + lag < n; i += 1) acc += centered[i] * centered[i + lag];
    scores.push(acc / denom);
  }
  return scores;
}

/**
 * Tempo from two envelopes (loudness and spectral flux). Every lag is folded into
 * the musical 72–168 BPM range, so a tempo's own harmonics reinforce each other
 * instead of producing octave errors.
 */
function estimateBpm(features: FrameFeatures[]): { bpm: number | null; confidence: number } {
  const minLag = Math.max(2, Math.floor((60 / 220) * FRAME_RATE));
  const maxLag = Math.ceil((60 / 50) * FRAME_RATE);
  if (features.length < maxLag * 3) return { bpm: null, confidence: 0 };

  const rmsSeries = features.map((frame) => frame.rms);
  const fluxSeries = features.map((frame, index) => {
    const previous = index > 0 ? features[index - 1].flux : frame.flux;
    return Math.max(0, frame.flux - previous * 0.3);
  });
  const rmsScores = autocorrelation(rmsSeries, minLag, maxLag);
  const fluxScores = autocorrelation(fluxSeries, minLag, maxLag);
  if (!rmsScores.length || !fluxScores.length) return { bpm: null, confidence: 0 };

  // Loudness modulation is the reliable tempo cue; spectral flux is only a
  // fallback for percussive music whose level stays steady.
  const rmsPeak = Math.max(...rmsScores);
  const fluxPeak = fluxScores.length ? Math.max(...fluxScores) : 0;
  const combined = rmsPeak >= 0.25 || fluxScores.length === 0 ? rmsScores : fluxScores;
  let bestIndex = 0;
  for (let i = 1; i < combined.length; i += 1) if (combined[i] > combined[bestIndex]) bestIndex = i;
  const peak = combined[bestIndex];
  if (peak < 0.12 || (rmsPeak < 0.12 && fluxPeak < 0.12)) return { bpm: null, confidence: 0 };

  // Sub-frame precision: integer lags quantise BPM far too coarsely.
  const prev = combined[bestIndex - 1] ?? peak;
  const next = combined[bestIndex + 1] ?? peak;
  const curvature = prev - 2 * peak + next;
  const shift = Math.abs(curvature) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (prev - next)) / curvature)) : 0;
  const refinedLag = minLag + bestIndex + shift;
  if (refinedLag <= 0) return { bpm: null, confidence: 0 };
  const rawBpm = (60 * FRAME_RATE) / refinedLag;

  // Choose the musically plausible octave (80–160 BPM) by real envelope support.
  const supportAt = (bpm: number): number => {
    const lag = (60 * FRAME_RATE) / bpm;
    const position = lag - minLag;
    if (position < 0 || position > combined.length - 1) return 0;
    const low = Math.floor(position);
    const high = Math.min(combined.length - 1, low + 1);
    return combined[low] * (high - position) + combined[high] * (position - low);
  };
  const candidates = [rawBpm / 2, rawBpm, rawBpm * 2]
    .map((bpm) => {
      let value = bpm;
      while (value < 40) value *= 2;
      while (value > 320) value /= 2;
      return value;
    })
    .filter((bpm) => bpm >= 78 && bpm <= 162);
  const chosen = candidates.length
    ? candidates.reduce((best, bpm) => (supportAt(bpm) > supportAt(best) ? bpm : best), candidates[0])
    : (() => {
        let value = rawBpm;
        while (value < 80) value *= 2;
        while (value > 160) value /= 2;
        return value;
      })();

  const second = combined.filter((_, i) => Math.abs(i - bestIndex) > 2).reduce((max, value) => Math.max(max, value), 0);
  const confidence = Math.max(0.15, Math.min(0.97, 0.25 + Math.min(0.5, peak * 0.75) + Math.min(0.22, (peak - second) * 0.6)));
  return { bpm: Math.round(chosen * 10) / 10, confidence: Math.round(confidence * 100) / 100 };
}

function estimateKey(features: FrameFeatures[], pcm: Float32Array, musicFrames: boolean[]): string | null {
  const chroma = new Float64Array(12);
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const mag = new Float64Array(FRAME / 2);
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i += 1) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const binHz = 16000 / FRAME;
  let used = 0;
  for (let f = 0; f < features.length; f += 4) {
    if (!musicFrames[f]) continue;
    const offset = f * HOP;
    if (offset + FRAME > pcm.length) break;
    // Hann windowing suppresses leakage so only genuine partials reach the chroma.
    for (let i = 0; i < FRAME; i += 1) {
      re[i] = pcm[offset + i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 1; k < mag.length; k += 1) mag[k] = Math.hypot(re[k], im[k]);
    for (let k = 6; k < 700; k += 1) {
      const hz = k * binHz;
      if (hz < 80 || hz > 3600) continue;
      if (!(mag[k] > mag[k - 1] && mag[k] >= mag[k + 1])) continue;
      const magnitude = mag[k];
      if (magnitude <= 0) continue;
      const midi = 69 + 12 * Math.log2(hz / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      chroma[pc] += magnitude;
    }
    used += 1;
  }
  if (used < 4) return null;
  const total = chroma.reduce((a, b) => a + b, 0) || 1;
  for (let i = 0; i < 12; i += 1) chroma[i] /= total;

  const correlate = (profile: number[], rotation: number): number => {
    const meanX = chroma.reduce((a, b) => a + b, 0) / 12;
    const meanY = profile.reduce((a, b) => a + b, 0) / 12;
    let num = 0;
    let dx = 0;
    let dy = 0;
    for (let i = 0; i < 12; i += 1) {
      const x = chroma[(i + rotation) % 12] - meanX;
      const y = profile[i] - meanY;
      num += x * y;
      dx += x * x;
      dy += y * y;
    }
    const denom = Math.sqrt(dx * dy);
    return denom > 0 ? num / denom : 0;
  };

  let best = { rotation: 0, minor: false, score: -Infinity };
  for (let rotation = 0; rotation < 12; rotation += 1) {
    const major = correlate(MAJOR_PROFILE, rotation);
    const minor = correlate(MINOR_PROFILE, rotation);
    if (major > best.score) best = { rotation, minor: false, score: major };
    if (minor > best.score) best = { rotation, minor: true, score: minor };
  }
  if (best.score < 0.35) return null;
  return `${NOTE_NAMES[best.rotation]} ${best.minor ? "minor" : "major"}`;
}

function describe(analysis: Omit<MusicAnalysis, "trackName" | "mood" | "instruments">): { mood: string[]; instruments: string[]; trackName: string } {
  const mood: string[] = [];
  const instruments: string[] = [];
  const { brightnessHz, bassRatio, onsetDensity, stability, key, bpm } = analysis;

  if (analysis.musicScore - analysis.speechScore > 0.25) mood.push("clearly present");
  if (stability > 0.62) mood.push("sustained");
  if (onsetDensity > 2.4) mood.push("rhythmic");
  else mood.push("gentle");
  if (brightnessHz > 2200) mood.push("bright");
  else if (brightnessHz < 1200) mood.push("warm");
  if (key?.includes("minor")) mood.push("emotive");
  else mood.push("uplifting");

  if (bassRatio > 0.3) instruments.push("deep bass / sub bed");
  if (stability > 0.6 && brightnessHz < 2000) instruments.push("pad or strings");
  if (onsetDensity > 2.2) instruments.push("soft percussion");
  if (brightnessHz > 2600) instruments.push("bells or plucked synth");
  if (!instruments.length) instruments.push("ambient texture");
  if (analysis.segments.some((segment) => segment.kind === "music-only")) instruments.push("intro/outro bed");

  const unique = (items: string[]) => Array.from(new Set(items)).slice(0, 3);
  const tempo = bpm ? `${Math.round(bpm)} BPM` : "free tempo";
  const trackName = `${unique(mood).join(" ")} ${instruments[0]} — ${tempo}${key ? `, ${key}` : ""}`;
  return { mood: unique(mood), instruments: unique(instruments), trackName };
}

export function analyzeBackgroundMusic(pcm: Float32Array, durationSeconds: number): MusicAnalysis {
  const duration = Math.max(0.1, durationSeconds || pcm.length / 16000);
  const features = analyzeFrames(pcm);
  if (features.length < 8) {
    return {
      duration,
      hasMusic: false,
      confidence: 0,
      musicRatio: 0,
      segments: [],
      bpm: null,
      bpmConfidence: 0,
      key: null,
      brightnessHz: 0,
      bassRatio: 0,
      loudnessDb: -90,
      onsetDensity: 0,
      stability: 0,
      speechScore: 0,
      musicScore: 0,
      mood: [],
      instruments: [],
      trackName: "No analysable audio",
      identification: { engine: "dsp", title: null, artist: null, album: null, label: null, timecode: null, link: null },
    };
  }

  const rmsValues = features.map((frame) => frame.rms);
  const globalMedianRms = median(rmsValues) || 1e-6;
  // Speech modulation sits around 3–7 Hz; the frame rate is ~15.6 Hz.
  const speechModulation = modulationStrength(rmsValues, Math.floor(FRAME_RATE / 7), Math.ceil(FRAME_RATE / 3));
  const musicModulation = modulationStrength(rmsValues, Math.floor(FRAME_RATE / 1.4), Math.ceil(FRAME_RATE / 0.4));

  const musicFrames: boolean[] = [];
  const speechFrames: boolean[] = [];
  const BLOCK = 8; // ~0.5s
  for (let start = 0; start < features.length; start += BLOCK) {
    const block = features.slice(start, start + BLOCK);
    if (!block.length) {
      for (let i = 0; i < BLOCK && start + i < features.length; i += 1) { musicFrames.push(false); speechFrames.push(false); }
      continue;
    }
    const blockRms = block.map((frame) => frame.rms);
    const blockMedian = median(blockRms) || 1e-6;
    const quietRatio = blockRms.filter((value) => value < blockMedian * 0.4).length / block.length;
    const harmonic = median(block.map((frame) => frame.harmonicRatio));
    const bass = median(block.map((frame) => frame.bass));
    const flatness = median(block.map((frame) => frame.flatness));
    const centroidSpread = Math.max(...block.map((f) => f.centroid)) - Math.min(...block.map((f) => f.centroid));
    const modulation = modulationStrength(blockRms, 1, 4);
    const audible = blockMedian > globalMedianRms * 0.22;

    let musicScore = 0;
    let speechScore = 0;
    musicScore += harmonic * 0.9;
    musicScore += Math.min(1, bass * 2.4) * 0.75;
    musicScore += Math.min(1, musicModulation * 3.2) * 0.4;
    musicScore += (1 - Math.min(1, quietRatio * 2.2)) * 0.45;
    musicScore += Math.min(1, (1 - flatness) * 1.4) * 0.3;
    musicScore += Math.max(0, 1 - centroidSpread / 2600) * 0.35;

    speechScore += Math.min(1, speechModulation * 2.6) * 0.95;
    speechScore += Math.min(1, quietRatio * 2.4) * 0.8;
    speechScore += Math.min(1, median(block.map((f) => f.speechBand)) * 1.9) * 0.7;
    speechScore += Math.min(1, modulation * 2.2) * 0.35;
    speechScore += flatness * 0.35;

    const isSpeech = audible && speechScore > musicScore;
    const isMusic = audible && musicScore >= speechScore + 0.06 && musicScore > 1.05;
    for (let i = 0; i < BLOCK && start + i < features.length; i += 1) {
      musicFrames.push(isMusic);
      speechFrames.push(isSpeech);
    }
  }

  const musicSeconds = musicFrames.filter(Boolean).length / FRAME_RATE;
  const speechSeconds = speechFrames.filter(Boolean).length / FRAME_RATE;
  const musicRatio = Math.min(1, musicSeconds / duration);

  // Group music frames into timecoded segments.
  const segments: MusicSegment[] = [];
  let runStart = -1;
  for (let i = 0; i <= musicFrames.length; i += 1) {
    const active = i < musicFrames.length && musicFrames[i];
    if (active && runStart < 0) runStart = i;
    if (!active && runStart >= 0) {
      const startTime = runStart / FRAME_RATE;
      const endTime = Math.min(duration, i / FRAME_RATE);
      if (endTime - startTime >= 1.2) {
        const block = features.slice(runStart, i);
        const speechInside = speechFrames.slice(runStart, i).filter(Boolean).length;
        segments.push({
          start: Math.round(startTime * 100) / 100,
          end: Math.round(endTime * 100) / 100,
          kind: speechInside > block.length * 0.25 ? "under-speech" : "music-only",
          energy: block.length ? block.reduce((sum, frame) => sum + frame.rms, 0) / block.length : 0,
        });
      }
      runStart = -1;
    }
  }

  const tempo = estimateBpm(features);
  const key = segments.length ? estimateKey(features, pcm, musicFrames) : null;
  const musicFeatureSet = features.filter((_, index) => musicFrames[index]);
  const pool = musicFeatureSet.length > 4 ? musicFeatureSet : features;
  const brightnessHz = median(pool.map((frame) => frame.centroid));
  const bassRatio = median(pool.map((frame) => frame.bass));
  const stability = 1 - Math.min(1, median(pool.map((frame) => frame.flatness)) * 1.6);
  const onsetDensity = median(pool.map((frame) => frame.flux)) > 0
    ? pool.filter((frame) => frame.flux > median(pool.map((f) => f.flux)) * 1.5).length / Math.max(0.5, (pool.length / FRAME_RATE))
    : 0;
  const meanRms = rmsValues.reduce((a, b) => a + b, 0) / rmsValues.length || 1e-9;
  const loudnessDb = Math.round((20 * Math.log10(meanRms) - 0.691) * 10) / 10;

  const musicScore = segments.length ? Math.min(1, (musicSeconds / Math.max(0.5, duration)) * 0.7 + 0.3) : 0;
  const speechScore = Math.min(1, speechSeconds / Math.max(0.5, duration));
  const hasMusic = segments.length > 0 && musicRatio > 0.04;
  const confidence = hasMusic
    ? Math.max(0.05, Math.min(0.99, musicRatio * 0.6 + musicScore * 0.25 + Math.min(1, stability) * 0.15))
    : Math.min(0.4, musicRatio * 2);

  // Without a confirmed music bed, tempo/key are meaningless — do not invent them.
  if (!hasMusic) {
    return {
      duration: Math.round(duration * 100) / 100,
      hasMusic: false,
      confidence: Math.round(confidence * 100) / 100,
      musicRatio: Math.round(musicRatio * 1000) / 1000,
      segments: [],
      bpm: null,
      bpmConfidence: 0,
      key: null,
      brightnessHz: Math.round(brightnessHz),
      bassRatio: Math.round(bassRatio * 1000) / 1000,
      loudnessDb,
      onsetDensity: Math.round(onsetDensity * 100) / 100,
      stability: Math.round(stability * 1000) / 1000,
      speechScore: Math.round(speechScore * 100) / 100,
      musicScore: Math.round(musicScore * 100) / 100,
      mood: [],
      instruments: [],
      trackName: "No background music detected",
      identification: { engine: "dsp", title: null, artist: null, album: null, label: null, timecode: null, link: null },
    };
  }

  const base: Omit<MusicAnalysis, "trackName" | "mood" | "instruments"> = {
    duration: Math.round(duration * 100) / 100,
    hasMusic,
    confidence: Math.round(confidence * 100) / 100,
    musicRatio: Math.round(musicRatio * 1000) / 1000,
    segments: segments.slice(0, 40),
    bpm: tempo.bpm,
    bpmConfidence: Math.round(tempo.confidence * 100) / 100,
    key,
    brightnessHz: Math.round(brightnessHz),
    bassRatio: Math.round(bassRatio * 1000) / 1000,
    loudnessDb,
    onsetDensity: Math.round(onsetDensity * 100) / 100,
    stability: Math.round(stability * 1000) / 1000,
    speechScore: Math.round(speechScore * 100) / 100,
    musicScore: Math.round(musicScore * 100) / 100,
    identification: { engine: "dsp", title: null, artist: null, album: null, label: null, timecode: null, link: null },
  };
  return { ...base, ...describe(base) };
}

/** Strongest music window, used as the fingerprint excerpt for commercial recognition. */
export function bestFingerprintWindow(analysis: MusicAnalysis, durationSeconds: number, wantedSeconds = 25): { start: number; length: number } {
  const longest = [...analysis.segments].sort((a, b) => b.end - b.start - (a.end - a.start))[0];
  if (longest) {
    const length = Math.min(wantedSeconds, longest.end - longest.start);
    return { start: longest.start, length: Math.max(6, length) };
  }
  const start = Math.min(Math.max(0, durationSeconds - wantedSeconds), Math.max(0, durationSeconds * 0.2));
  return { start, length: Math.min(wantedSeconds, Math.max(6, durationSeconds - start)) };
}
