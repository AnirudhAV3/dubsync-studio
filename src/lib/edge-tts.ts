import { randomBytes, randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  CHROMIUM_MAJOR_VERSION,
  SEC_MS_GEC_VERSION,
  TRUSTED_CLIENT_TOKEN,
  generateSecMsGec,
} from "@/lib/edge-token";
import type { LanguageCode } from "@/lib/studio";

/**
 * Microsoft neural read-aloud voices. These are real recorded-quality neural
 * voices with native Telugu and Hindi speakers of BOTH genders, and need no
 * API key:
 *   Telugu: Mohan (male), Shruti (female)
 *   Hindi:  Madhur (male), Swara (female)
 */
export const EDGE_VOICES: Record<LanguageCode, { male: string; female: string }> = {
  te: { male: "te-IN-MohanNeural", female: "te-IN-ShrutiNeural" },
  hi: { male: "hi-IN-MadhurNeural", female: "hi-IN-SwaraNeural" },
};

export interface EdgeRequest {
  voice: string;
  text: string;
  pitchHz?: number;
  ratePercent?: number;
}

class EdgeError extends Error {
  status?: number;
  serverDate?: string;
}

let clockSkewSeconds = 0;

function escapeXml(text: string): string {
  return text
    // Characters that are not legal in XML 1.0.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function signed(value: number, unit: string): string {
  const rounded = Math.round(value);
  return `${rounded >= 0 ? "+" : ""}${rounded}${unit}`;
}

function timestamp(): string {
  const now = new Date();
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${days[now.getUTCDay()]} ${months[now.getUTCMonth()]} ${pad(now.getUTCDate())} ${now.getUTCFullYear()} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

function synthesizeOnce(request: EdgeRequest, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const token = generateSecMsGec(Date.now() / 1000 + clockSkewSeconds);
    const url =
      `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
      `?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&ConnectionId=${randomUUID().replace(/-/g, "")}` +
      `&Sec-MS-GEC=${token}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;

    const socket = new WebSocket(url, {
      handshakeTimeout: Math.min(15_000, timeoutMs),
      headers: {
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: `muid=${randomBytes(16).toString("hex").toUpperCase()};`,
      },
    });

    const audio: Buffer[] = [];
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.terminate();
      } catch {
        // Socket already closed.
      }
      if (error) return reject(error);
      const buffer = Buffer.concat(audio);
      if (buffer.length < 600) return reject(new EdgeError("The neural voice returned no audio."));
      resolve(buffer);
    };
    const timer = setTimeout(() => finish(new EdgeError("The neural voice timed out.")), timeoutMs);

    socket.on("open", () => {
      socket.send(
        `X-Timestamp:${timestamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" },
                  outputFormat: "audio-24khz-48kbitrate-mono-mp3",
                },
              },
            },
          }),
      );
      const ssml =
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
        `<voice name='${request.voice}'>` +
        `<prosody pitch='${signed(request.pitchHz ?? 0, "Hz")}' rate='${signed(request.ratePercent ?? 0, "%")}' volume='+0%'>` +
        `${escapeXml(request.text)}</prosody></voice></speak>`;
      socket.send(
        `X-RequestId:${randomUUID().replace(/-/g, "")}\r\nContent-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${timestamp()}Z\r\nPath:ssml\r\n\r\n${ssml}`,
      );
    });

    socket.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (!isBinary) {
        if (buffer.toString("utf8").includes("Path:turn.end")) finish(null);
        return;
      }
      if (buffer.length < 2) return;
      const headerLength = buffer.readUInt16BE(0);
      if (headerLength + 2 > buffer.length) return;
      const headers = buffer.subarray(2, 2 + headerLength).toString("utf8");
      if (!headers.includes("Path:audio")) return;
      audio.push(buffer.subarray(2 + headerLength));
    });

    socket.on("unexpected-response", (_request, response) => {
      const error = new EdgeError(`The neural voice service refused the request (${response.statusCode}).`);
      error.status = response.statusCode;
      const date = response.headers.date;
      if (typeof date === "string") error.serverDate = date;
      finish(error);
    });
    socket.on("error", (error: Error) => finish(new EdgeError(error.message || "Neural voice connection failed.")));
    socket.on("close", () => {
      if (audio.length) finish(null);
      else finish(new EdgeError("The neural voice connection closed early."));
    });
  });
}

/** Synthesize one piece of text with retries and automatic clock-skew repair. */
export async function edgeSynthesize(request: EdgeRequest, timeoutMs = 30_000): Promise<Buffer> {
  let lastError: Error = new EdgeError("Neural voice failed.");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await synthesizeOnce(request, timeoutMs);
    } catch (error) {
      lastError = error instanceof Error ? error : new EdgeError("Neural voice failed.");
      const edgeError = error as EdgeError;
      if (edgeError.status === 403 && edgeError.serverDate) {
        const serverSeconds = Date.parse(edgeError.serverDate) / 1000;
        if (Number.isFinite(serverSeconds)) clockSkewSeconds = serverSeconds - Date.now() / 1000;
      }
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
  throw lastError;
}

let availability: { ok: boolean; at: number } | null = null;

/** Cached reachability probe so the UI can truthfully report the active engine. */
export async function edgeAvailable(): Promise<boolean> {
  const ttl = availability?.ok ? 5 * 60_000 : 30_000;
  if (availability && Date.now() - availability.at < ttl) return availability.ok;
  try {
    await edgeSynthesize({ voice: EDGE_VOICES.hi.male, text: "नमस्ते" }, 12_000);
    availability = { ok: true, at: Date.now() };
  } catch (error) {
    console.warn("Neural voice probe failed:", error instanceof Error ? error.message : error);
    availability = { ok: false, at: Date.now() };
  }
  return availability.ok;
}

export function markEdgeResult(ok: boolean): void {
  availability = { ok, at: Date.now() };
}
