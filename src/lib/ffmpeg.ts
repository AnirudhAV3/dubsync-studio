import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";

export const AUDIO_RATE = 24000;

export function ffmpegPath(): string {
  if (!ffmpegStatic) {
    throw new Error("The bundled ffmpeg binary is unavailable.");
  }
  return ffmpegStatic;
}

export function hasFfmpeg(): boolean {
  return Boolean(ffmpegStatic);
}

export interface FfmpegResult {
  stderr: string;
  stdout: string;
}

export function runFfmpeg(
  args: string[],
  timeoutMs = 240_000,
  options?: { loglevel?: string; allowFailure?: boolean; onProgress?: (outputSeconds: number) => void },
): Promise<FfmpegResult> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    let stdout = "";
    let settled = false;
    // NOTE: do NOT pass -nostdin — in this ffmpeg build it corrupts raw PCM
    // input timing (audio stretched 4x). stdin is already detached via stdio.
    // With onProgress, ffmpeg writes machine-readable progress to stdout so
    // long encodes can report how far they really are.
    const progressArgs = options?.onProgress ? ["-progress", "pipe:1", "-nostats"] : [];
    const child = spawn(
      ffmpegPath(),
      ["-hide_banner", "-loglevel", options?.loglevel ?? "error", ...progressArgs, ...args],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stderr, stdout });
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("Video processing timed out. Try a shorter clip."));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (options?.onProgress) {
        // Both keys are reported in microseconds by ffmpeg.
        const matches = [...text.matchAll(/out_time_(?:us|ms)=(\d+)/g)];
        if (matches.length) {
          const seconds = Number(matches[matches.length - 1][1]) / 1_000_000;
          if (Number.isFinite(seconds)) options.onProgress(seconds);
        }
        return;
      }
      stdout += text;
      if (stdout.length > 100_000) stdout = stdout.slice(-100_000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 100_000) stderr = stderr.slice(-100_000);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0 || (options?.allowFailure && code !== null)) finish(null);
      else finish(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-1200) || "unknown error"}`));
    });
  });
}

export interface MediaInfo {
  duration: number;
  videoCodec: string;
  pixelFormat: string;
  /** True when the video stream can be stream-copied and still play in a browser. */
  copySafe: boolean;
}

/**
 * Measure the real audio track length by decoding it to null. MP4 probe logs
 * rarely carry a per-stream duration, and a full decode is the only way to
 * catch a corrupted (e.g. 4x-stretched) audio track.
 */
export async function measureAudioDurationSeconds(filePath: string): Promise<number> {
  const { stderr } = await runFfmpeg(["-i", filePath, "-map", "0:a", "-f", "null", "-"], 300_000, {
    loglevel: "info",
  });
  const matches = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  if (!matches.length) return 0;
  const last = matches[matches.length - 1];
  return parseHms(Number(last[1]), Number(last[2]), Number(last[3]));
}

function parseHms(hours: number, minutes: number, seconds: number): number {
  return hours * 3600 + minutes * 60 + seconds;
}

function parseMediaInfo(log: string): MediaInfo {
  const container = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  let duration = 0;
  if (container) {
    duration = parseHms(Number(container[1]), Number(container[2]), Number(container[3]));
  } else {
    const streamMatches = [...log.matchAll(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    if (streamMatches.length) {
      duration = Math.max(...streamMatches.map((match) => parseHms(Number(match[1]), Number(match[2]), Number(match[3]))));
    }
  }
  const videoLine = log.split(/\r?\n/).find((line) => /Video:/.test(line)) || "";
  const videoCodec = (videoLine.match(/Video:\s*([a-z0-9]+)/i) || [])[1]?.toLowerCase() || "";
  const pixelFormat = (videoLine.match(/,\s*(yuv[\w0-9]+|rgb[\w0-9]*|gray[\w0-9]*|bgr[\w0-9]*|gbr[\w0-9]*)/i) || [])[1] || "";
  // Browsers only reliably decode 8-bit H.264 in MP4. HEVC, AV1, VP9, and
  // 10/12-bit H.264 must be re-encoded to stay playable.
  const is8Bit = !/(10|12|16)(le|ll|l)\b/.test(pixelFormat) && !/10bit|12bit|16bit/i.test(pixelFormat);
  const copySafe = videoCodec === "h264" && is8Bit;
  return { duration, videoCodec, pixelFormat, copySafe };
}

/**
 * Probe a media file's real duration and whether its video stream can be
 * stream-copied and still play in a browser. A no-output `-i` probe exits
 * non-zero by design, so we allow the failure and parse the input log.
 */
export async function probeMediaInfo(filePath: string): Promise<MediaInfo> {
  let log = "";
  try {
    const result = await runFfmpeg(["-i", filePath], 60_000, { loglevel: "info", allowFailure: true });
    log = result.stderr;
  } catch (error) {
    log = error instanceof Error ? error.message : "";
  }
  return parseMediaInfo(log);
}

export async function probeDurationSeconds(filePath: string): Promise<number> {
  const info = await probeMediaInfo(filePath);
  return info.duration;
}

/** atempo accepts 0.5–2.0; chain several filters for more aggressive sync fits. */
export function atempoChain(factor: number): string {
  const safe = Math.min(16, Math.max(0.0625, Number.isFinite(factor) ? factor : 1));
  let remaining = safe;
  const filters: string[] = [];
  while (remaining > 2) {
    filters.push("atempo=2.0");
    remaining /= 2;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining *= 2;
  }
  filters.push(`atempo=${remaining.toFixed(4)}`);
  return filters.join(",");
}

export function ffmpegNumber(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(3);
}
